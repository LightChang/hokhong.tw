// 品項照片對照表（overrides/crop-photos.json）的唯一讀取點。
// 鍵是品項頁的 slug（n04-…、n05-…）、肉蛋的 meat/<零售欄名> 或 meat/<slug>；site/<名稱> 是版面用的場景照。
// 沒有登錄的品項回 null，畫面改用 Pic.astro 的字卡，不找「長得像」的照片代替：照片一定要是那個品項。
// 補照片：檔案放 public/photos/<file>.webp（640 寬）與 <file>-s.webp（240 寬），對照表加一筆；
// 還缺哪些跑 node scripts/photo-missing.mjs。
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const table = JSON.parse(readFileSync(join(process.cwd(), 'overrides/crop-photos.json'), 'utf-8'));
export const photoOf = (key) => table.items[key] ?? null;
export const allPhotos = () => table.items;
