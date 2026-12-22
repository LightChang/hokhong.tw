// 排程執行器：依各來源的更新頻次算出「下次該抓的時間」，只跑到期的來源。
//
// 設計理由：cron 硬編時間的話，主機沒開機／跑失敗的那次就永久漏掉。這支把「下次到期時間」
// 存成狀態，cron 只要每小時叫一次它，漏掉的會在下一次自動補跑。
//
// 用法：
//   node ingest/run.mjs              # 跑所有到期的來源
//   node ingest/run.mjs --list       # 只列出每個來源的到期狀況，不執行
//   node ingest/run.mjs --force <id> # 不管到期與否，強制跑某支
//   node ingest/run.mjs --dry        # 印出會執行什麼，但不真的執行
//   node ingest/run.mjs --moa        # 只跑農業部的來源（tw8 代抓用，之後跑 ingest/moa-bundle.mjs 打包上傳）
//
// cron 只需要一行：  0 * * * * cd <專案> && node ingest/run.mjs >> ingest/log/run.log 2>&1
import { execFile } from 'node:child_process';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { promisify } from 'node:util';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const run = promisify(execFile);
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const STATE = join(ROOT, 'ingest', 'state.json');
const CERT = 'ingest/certs/twca-secure-ssl-2023g3.pem';

// 頻次：daily | weekly（週一）| monthly（每月 N 日）。時間一律台北時間。
// critical: 來源是滾動視窗，漏跑會永久掉資料（見 ingest/SCHEDULE.md §1）
// moa: 來源在 data.moa.gov.tw／amis.afa.gov.tw。2026-10-22 起只讓台灣 IP 連，由 tw8（台灣主機）代抓，
//      見下方 MOA_SUPPLIED 與 ingest/moa-bundle.mjs。
//      臺中市 newdatacenter.taichung.gov.tw 2026-12-09（台北）起同樣擋境外，taichung-retail 也走這條。
export const jobs = [
  { id: 'tap-trans', freq: 'daily', at: 2, critical: true, moa: true, args: ['ingest/sources/moa-reference.mjs', 'tap-trans'] },
  { id: 'taichung-retail', freq: 'daily', at: 2, critical: true, moa: true, args: ['ingest/sources/retail.mjs', 'taichung-retail'], cert: true },
  // 近 60 天缺的補、最近 7 天覆寫（理由見 farm-trans.mjs 檔頭）
  { id: 'farm-trans', freq: 'daily', at: 2, moa: true, args: ['ingest/sources/farm-trans.mjs', '--recent', '60', '--refetch-days', '7'] },
  { id: 'origin-price', freq: 'daily', at: 2, moa: true, args: ['ingest/sources/moa-reference.mjs', 'origin-price'] },
  { id: 'cwa-typhoon-warnings', freq: 'daily', at: 2, args: ['ingest/sources/cwa-typhoon-warnings.mjs'] },
  // 寒流判定（臺北站最低氣溫）：只抓這個月與上個月；歷年的在 overrides/cwa-taipei-tmin.json（2026-11-24）
  { id: 'cwa-taipei-tmin', freq: 'daily', at: 2, args: ['ingest/sources/cwa-taipei-tmin.mjs'] },
  // 畜禽：四支都是一次回全部歷史（合計約 16 萬列、每次約 110 秒），每天整份覆蓋，不會掉資料
  { id: 'animal-trans', freq: 'daily', at: 2, moa: true, args: ['ingest/sources/animal-trans.mjs'] },
  { id: 'market-rest-farm', freq: 'weekly', at: 3, moa: true, args: ['ingest/sources/moa-reference.mjs', 'market-rest-farm'] },
  { id: 'crop-forecast', freq: 'weekly', at: 3, moa: true, args: ['ingest/sources/moa-reference.mjs', 'crop-forecast'] },
  { id: 'crop-codes', freq: 'monthly', day: 1, at: 4, moa: true, args: ['ingest/sources/moa-reference.mjs', 'crop-unified', 'crop-crosswalk'] },
  { id: 'origin-monthly', freq: 'monthly', day: 1, at: 4, moa: true, args: ['ingest/sources/moa-reference.mjs', 'origin-price-monthly', 'peak-season-origin'] },
  { id: 'amis-product-changed', freq: 'monthly', day: 1, at: 4, moa: true, args: ['ingest/sources/amis-product-changed.mjs'] },
  { id: 'dgbas-cpi-items', freq: 'monthly', day: 6, at: 4, args: ['ingest/sources/retail.mjs', 'dgbas-cpi-items'], cert: true },
];

const TZ = 8 * 3600_000;                                    // 台北時間 = UTC+8
const tpe = (d) => new Date(d.getTime() + TZ);              // 轉成「台北掛鐘」的 UTC 視圖
const fromTpe = (d) => new Date(d.getTime() - TZ);
const iso = (d) => d.toISOString();

// 從 `from` 之後的下一個到期時刻
export function nextDue(job, from) {
  const t = tpe(from);
  const at = job.at ?? 2;
  const d = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate(), at, 0, 0));
  const bump = () => {
    if (job.freq === 'daily') d.setUTCDate(d.getUTCDate() + 1);
    else if (job.freq === 'weekly') d.setUTCDate(d.getUTCDate() + 1);
    else d.setUTCDate(d.getUTCDate() + 1);
  };
  // 先推到 from 之後，再滿足「星期一」或「每月 N 日」的條件
  while (d <= t || (job.freq === 'weekly' && d.getUTCDay() !== 1) || (job.freq === 'monthly' && d.getUTCDate() !== job.day)) bump();
  return fromTpe(d);
}

const loadState = async () => JSON.parse(await readFile(STATE, 'utf8').catch(() => '{}'));

async function main() {
  const argv = process.argv.slice(2);
  const list = argv.includes('--list');
  const dry = argv.includes('--dry');
  const force = argv[argv.indexOf('--force') + 1];
  const forced = argv.includes('--force') ? jobs.filter((j) => j.id === force) : null;
  if (argv.includes('--force') && !forced.length) throw new Error(`--force 找不到來源：${force}（可用：${jobs.map((j) => j.id).join(', ')}）`);

  const state = await loadState();
  const now = new Date();
  const pool = argv.includes('--moa') ? jobs.filter((j) => j.moa) : jobs;
  const due = forced ?? pool.filter((j) => !state[j.id]?.nextDueAt || new Date(state[j.id].nextDueAt) <= now);
  // GitHub runner 連不上農業部（2026-10-22 起只收台灣 IP）：tw8 代抓的資料已經由 daily.yml 解到 ingest/raw/，
  // 這裡只認帳、不再自己抓（自己抓只會逾時，白等幾分鐘還留下一堆失敗）。
  // tw8 上次成功太久（超過該頻次一輪＋緩衝）的來源不認，照舊自己試、失敗就留註記，不假裝有新資料。
  const MOA_FRESH_HOURS = { daily: 30, weekly: 8 * 24, monthly: 32 * 24 };
  const supplied = process.env.MOA_SUPPLIED
    ? JSON.parse(await readFile(process.env.MOA_SUPPLIED, 'utf8').catch(() => '{"sources":{}}'))
    : null;
  const suppliedAt = (j) => {
    const at = j.moa && supplied?.sources?.[j.id]?.lastSuccessAt;
    return at && now - new Date(at) <= MOA_FRESH_HOURS[j.freq] * 3600_000 ? at : null;
  };

  if (list) {
    for (const j of jobs) {
      const s = state[j.id] ?? {};
      const overdue = !s.nextDueAt || new Date(s.nextDueAt) <= now;
      console.log([
        overdue ? '到期' : '未到',
        j.critical ? '關鍵' : '　　',
        j.id.padEnd(22),
        `頻次=${j.freq}${j.day ? `(${j.day}日)` : ''}`,
        `上次成功=${s.lastSuccessAt ?? '—'}`,
        `下次=${s.nextDueAt ?? '立即'}`,
        s.lastError ? `上次錯誤=${s.lastError}` : '',
      ].join('  '));
    }
    return;
  }

  console.error(`[${iso(now)}] 到期 ${due.length} 支：${due.map((j) => j.id).join(', ') || '無'}`);
  let failed = 0;
  let criticalFailed = 0;
  for (const j of due) {
    if (dry) { console.error(`[dry] node ${j.args.join(' ')}`); continue; }
    const at = suppliedAt(j);
    if (at) {
      state[j.id] = {
        lastAttemptAt: iso(now), lastSuccessAt: at, nextDueAt: iso(nextDue(j, now)), lastError: null,
        lastOutput: `tw8 代抓（${at}）：${supplied.sources[j.id].lastOutput ?? ''}`.slice(0, 300),
      };
      console.error(`  OK   ${j.id} 由 tw8 代抓（${at}）→ 下次 ${state[j.id].nextDueAt}`);
      continue;
    }
    const t0 = Date.now();
    const env = { ...process.env, ...(j.cert ? { NODE_EXTRA_CA_CERTS: CERT } : {}) };
    try {
      const { stderr } = await run(process.execPath, j.args, { cwd: ROOT, env, timeout: 3 * 3600_000, maxBuffer: 64 * 1024 * 1024 });
      state[j.id] = {
        lastAttemptAt: iso(new Date()), lastSuccessAt: iso(new Date()),
        nextDueAt: iso(nextDue(j, new Date())), lastError: null,
        lastOutput: (stderr ?? '').trim().split('\n').slice(-2).join(' | '),
      };
      console.error(`  OK   ${j.id} ${((Date.now() - t0) / 1000).toFixed(1)}s → 下次 ${state[j.id].nextDueAt}`);
    } catch (e) {
      failed++;
      const prev = state[j.id] ?? {};
      // 失敗不推遲到期時間：下一次呼叫會再試（關鍵來源尤其不能等到明天）
      // 錯誤訊息取 stderr 裡真正的 Error 行；最後一行常常只是「Node.js v22.x」版本字樣，看不出原因
      const lines = (e.stderr || e.message || '').trim().split('\n');
      const why = [/^\s*(\[cause\]: )?\w*Error: /, /\bcode: '|HTTP \d{3}|錯誤/].map((re) => lines.filter((l) => re.test(l)).join(' ／ ')).find(Boolean) ?? lines.pop();
      state[j.id] = { ...prev, lastAttemptAt: iso(new Date()), lastError: why.trim().slice(0, 300) };
      console.error(`  FAIL ${j.critical ? '[關鍵] ' : ''}${j.id} ${((Date.now() - t0) / 1000).toFixed(1)}s：${state[j.id].lastError}`);
      if (j.critical) criticalFailed++;
    }
  }
  if (!dry) {
    await mkdir(dirname(STATE), { recursive: true });
    await writeFile(STATE, JSON.stringify(state, null, 1) + '\n');
  }
  // 只有關鍵來源（滾動視窗、漏了會永久掉資料）失敗才回非零、擋住後面的建置部署。
  // 非關鍵來源（月更的參考表等）失敗照樣記在 state、下次再試，不讓它擋住當天的行情上線
  // （2026-10-01 amis-product-changed 第一次在 CI 跑就失敗，整天的資料沒發佈）。
  //
  // 在 GitHub Actions 上（GITHUB_ACTIONS=true，或 INGEST_SOFT_FAIL=1）：關鍵來源失敗時改用上次的資料照常建置部署，但留下 GitHub error 註記與摘要，
  // 不靜默。2026-10-23 起 data.moa.gov.tw 對境外 IP（含 GitHub runner、本機 Linode 東京）一律連線逾時，
  // 擋住部署也救不回漏掉的天數，只會讓台中零售等其他來源的新資料也上不了線。
  if (criticalFailed && (process.env.GITHUB_ACTIONS === 'true' || process.env.INGEST_SOFT_FAIL === '1')) {
    const bad = due.filter((j) => state[j.id]?.lastAttemptAt && state[j.id].lastError && j.critical).map((j) => j.id);
    const msg = `關鍵來源抓取失敗：${bad.join(', ')}。沿用上次資料照常發佈；滾動視窗來源漏掉的天數可能永久缺漏，請盡快處理`;
    console.log(`::error title=ingest 關鍵來源失敗::${msg}`);
    if (process.env.GITHUB_STEP_SUMMARY) await writeFile(process.env.GITHUB_STEP_SUMMARY, `### ⚠️ ingest\n\n${msg}\n`, { flag: 'a' });
  } else if (criticalFailed) process.exitCode = 1;
  else if (failed) console.error(`  ⚠️ ${failed} 支非關鍵來源失敗，照常繼續（已記入 state，下次再試）`);
  // 非關鍵來源失敗在 Actions 上也要看得到：2026-10-22 起行情（farm-trans）斷了一週，只有關鍵來源有註記，沒人發現
  if (failed && process.env.GITHUB_ACTIONS === 'true') {
    const bad = due.filter((j) => !j.critical && state[j.id]?.lastError && state[j.id].lastAttemptAt !== state[j.id].lastSuccessAt);
    for (const j of bad) {
      const msg = `${j.id} 抓取失敗，上次成功 ${state[j.id].lastSuccessAt ?? '—'}：${state[j.id].lastError}`;
      console.log(`::warning title=ingest 來源失敗::${msg}`);
      if (process.env.GITHUB_STEP_SUMMARY) await writeFile(process.env.GITHUB_STEP_SUMMARY, `- ${msg}\n`, { flag: 'a' });
    }
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
