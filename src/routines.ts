import type { DateStr, Habit, MeasureHabit, RoutineInfo } from "./types";
import { addDays, fmt, toDate } from "./dates";
import { habitStart } from "./stats";
import { doneOf, startedBy } from "./render/today";

// 메인 화면의 한 덩어리: 혼자 있는 습관이거나, 습관 여러 개를 묶은 루틴
export type Unit =
  | { kind: "habit"; h: Habit }
  | { kind: "routine"; routine: RoutineInfo; kids: Habit[] };

const nfc = (s: string) => s.normalize("NFC");

// 습관을 순서대로 보면서, 루틴에 속한 습관은 그 루틴의 첫 습관 자리에 한 덩어리로 모은다.
// 습관이 하나도 없는 루틴은 맨 뒤에 둔다. 없는 루틴 이름을 가진 습관은 혼자 있는 습관으로 본다.
export function buildUnits(habits: Habit[], routines: RoutineInfo[]): Unit[] {
  const byName = new Map(routines.map((r) => [nfc(r.name), r]));
  const units: Unit[] = [];
  const placed = new Map<string, Extract<Unit, { kind: "routine" }>>();
  for (const h of habits) {
    const r = h.routine ? byName.get(nfc(h.routine)) : undefined;
    if (!r) { units.push({ kind: "habit", h }); continue; }
    let u = placed.get(nfc(r.name));
    if (!u) { u = { kind: "routine", routine: r, kids: [] }; placed.set(nfc(r.name), u); units.push(u); }
    u.kids.push(h);
  }
  for (const r of routines) if (!placed.has(nfc(r.name))) units.push({ kind: "routine", routine: r, kids: [] });
  return units;
}

export function unitNames(u: Unit): string[] {
  return u.kind === "habit" ? [u.h.name] : u.kids.map((k) => k.name);
}

// 그 날 루틴에서 해야 할 습관 수와 한 습관 수 (아직 시작 안 한 습관은 세지 않는다)
export function routineDay(kids: Habit[], ds: DateStr, todayStr: DateStr) {
  let done = 0, total = 0;
  for (const h of kids) {
    if (!startedBy(h, ds, todayStr)) continue;
    total++;
    if (doneOf(h, ds)) done++;
  }
  return { done, total };
}

// 루틴 전체 기록: 날짜마다 해낸 비율(0~1), 다 한 날, 연속, 최근 7일 비율, 오늘 진행
export function routineStats(kids: Habit[], today: Date) {
  const todayStr = fmt(today);
  const entries = new Map<DateStr, number>();
  const full = new Set<DateStr>();
  let first = "";
  for (const h of kids) { const s = habitStart(h); if (s && (!first || s < first)) first = s; }
  if (first) {
    for (let d = toDate(first); fmt(d) <= todayStr; d = addDays(d, 1)) {
      const ds = fmt(d);
      const { done, total } = routineDay(kids, ds, todayStr);
      if (!total || !done) continue;
      entries.set(ds, done / total);
      if (done === total) full.add(ds);
    }
  }
  const t = routineDay(kids, todayStr, todayStr);
  let streak = 0;
  for (let d = full.has(todayStr) ? today : addDays(today, -1); full.has(fmt(d)); d = addDays(d, -1)) streak++;
  let wd = 0, wt = 0;
  for (let i = 0; i < 7; i++) { const r = routineDay(kids, fmt(addDays(today, -i)), todayStr); wd += r.done; wt += r.total; }
  return { entries, full, todayDone: t.done, todayTotal: t.total, streak, weekPct: wt ? Math.round((wd / wt) * 100) : 0 };
}

// 연도 격자(compactGrid)가 그대로 그릴 수 있게, 루틴을 '해낸 비율을 적는 양 기록 습관'처럼 바꾼다
export function routineAsHabit(r: RoutineInfo, entries: Map<DateStr, number>): MeasureHabit {
  return {
    kind: "measure", name: r.name, key: r.key, fm: {}, color: r.color, freqs: {}, freqsRaw: {}, days: {},
    target: { name: r.name, log: new Map() }, file: r.file, logDates: new Set(), items: null, itemsLog: null, itemsFile: null,
    isItems: false, archived: false, startDate: "", hiddenItems: [], routine: "",
    set: new Set(entries.keys()), unit: "", entries, explicit: {}, inferred: {}, monthGoals: { "0000-01": 1 },
  };
}
