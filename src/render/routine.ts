import type { DateStr, Habit, RoutineInfo, RoutineOpts } from "../types";
import { DAY_NAMES, tr } from "../i18n";
import { addDays, fmt } from "../dates";
import { makeColorDot, stopEditorGrab } from "../ui";
import { routineAsHabit, routineDay, routineStats } from "../routines";
import { compactGrid } from "./compact";
import { weekCellsOf } from "./today";

type Stats = ReturnType<typeof routineStats>;

const md = (ds: DateStr) => [Number(ds.slice(5, 7)), Number(ds.slice(8, 10))];

// 연도 격자 + 칸 농도 설명 + 올해 다 한 날 수
export function routineGridBody(card: HTMLElement, r: RoutineInfo, kids: Habit[], st: Stats, o: RoutineOpts) {
  const n = kids.length;
  const todayStr = fmt(o.today);
  compactGrid(card, routineAsHabit(r, st.entries), {
    ...o,
    cellLabel: (ds: DateStr) => {
      const { done, total } = routineDay(kids, ds, todayStr);
      const [m, d] = md(ds);
      return total ? tr("{0}월 {1}일 · {2}/{3}", m, d, done, total) : tr("{0}월 {1}일 · {2}", m, d, tr("기록 없음"));
    },
  });
  const rs = fmt(o.rangeStart), re = fmt(o.rangeEnd);
  let fullDays = 0;
  for (const ds of st.full) if (ds >= rs && ds <= re) fullDays++;
  const foot = card.createDiv({ cls: "hg-rfoot" });
  const lg = foot.createDiv({ cls: "hg-rlegend" });
  lg.createSpan({ text: `0/${n}` });
  for (const lv of [0, 34, 56, 100]) lg.createSpan({ cls: "hg-rlv" }).style.setProperty("--hg-level", `${lv}%`);
  lg.createSpan({ text: `${n}/${n}` });
  lg.createSpan({ cls: "hg-rnote", text: tr("칸 농도 = 그날 해낸 비율") });
  foot.createSpan({ cls: "hg-rtotal", text: tr("{0} 다 한 날 {1}일", o.rangeText ?? "", fullDays) });
}

// 메인 화면의 루틴 카드: 루틴 전체 격자 + 세부 습관 줄(최근 7일) + 새 습관 추가
export function renderRoutineCard(parent: HTMLElement, r: RoutineInfo, kids: Habit[], o: RoutineOpts) {
  const { today, weekStart } = o;
  const todayStr = fmt(today);
  const n = kids.length;
  const st = routineStats(kids, today);
  const allDone = st.todayTotal > 0 && st.todayDone >= st.todayTotal;
  const card = parent.createDiv({ cls: "hg-card hg-compact is-measure hg-routine" });
  if (o.color) card.style.setProperty("--hg-on", o.color);

  const head = card.createDiv({ cls: "hg-head hg-head-open" });
  const title = head.createDiv({ cls: "hg-title" });
  const dot = title.createSpan({ cls: "hg-dot" + (allDone ? " is-done" : "") });
  makeColorDot(dot, o);
  title.createSpan({ cls: "hg-name", text: r.name });
  title.createSpan({ cls: "hg-rtag", text: tr("루틴 · {0}개", n) });
  const right = head.createDiv({ cls: "hg-headright" });
  if (st.todayTotal) right.createSpan({ cls: "hg-goal" + (allDone ? " is-done" : ""), text: tr("오늘 {0}/{1}", st.todayDone, st.todayTotal) });
  if (o.onMore) {
    const more = right.createSpan({ cls: "hg-more hg-more-lg", text: "⋯" });
    more.setAttr("aria-label", tr("더 보기"));
    more.addEventListener("click", (evt: MouseEvent) => { evt.stopPropagation(); void o.onMore?.(evt); });
    stopEditorGrab(more);
  }
  right.createSpan({ cls: "hg-chev", text: "›" });
  head.setAttr("aria-label", tr("{0} 자세히 보기", r.name));
  head.addEventListener("click", () => { void o.onOpen?.(); });
  stopEditorGrab(head);

  if (!n) {
    card.createDiv({ cls: "hg-rempty", text: tr("아직 습관이 없어요. 아래 버튼으로 첫 습관을 넣어 보세요.") });
  } else {
    routineGridBody(card, r, kids, st, o);
    card.createDiv({ cls: "hg-rsep" });
    const bar = card.createDiv({ cls: "hg-rkbar" });
    const fold = bar.createDiv({ cls: "hg-rkfold", text: `${tr("세부 습관 {0}", n)} ${o.folded ? "▾" : "▴"}` });
    fold.setAttr("aria-label", o.folded ? tr("펼치기") : tr("접기"));
    fold.addEventListener("click", () => { void o.onFold?.(!o.folded); });
    stopEditorGrab(fold);
    if (!o.folded) {
      const days = [6, 5, 4, 3, 2, 1, 0].map((i) => addDays(today, -i));
      const dh = bar.createDiv({ cls: "hg-rkdays" });
      for (const d of days) dh.createSpan({ cls: "hg-rkday" + (fmt(d) === todayStr ? " is-today" : ""), text: DAY_NAMES[d.getDay()] });
      dh.createSpan({ cls: "hg-rkcount" });
      const list = card.createDiv({ cls: "hg-rklist" });
      for (const h of kids) {
        const row = list.createDiv({ cls: "hg-rkrow" });
        const name = row.createDiv({ cls: "hg-rkname" });
        name.createSpan({ cls: "hg-rkdot" });
        name.createSpan({ text: h.name });
        name.setAttr("aria-label", tr("{0} 자세히 보기", h.name));
        name.addEventListener("click", () => o.onKid(h));
        stopEditorGrab(name);
        const cellsEl = row.createDiv({ cls: "hg-rkcells" });
        const cells = weekCellsOf(h, days, todayStr, weekStart);
        for (const c of cells) {
          const el = cellsEl.createDiv({ cls: `hg-rkcell is-${c.state}` + (c.ds === todayStr ? " is-todaycell" : "") });
          el.setAttr("aria-label", `${h.name} · ${c.ds}`);
          if (c.state !== "future" && c.state !== "off") { el.addClass("is-clickable"); el.addEventListener("click", () => { void o.onCell(h, c.ds); }); }
          stopEditorGrab(el);
        }
        cellsEl.createSpan({ cls: "hg-rkcount", text: `${cells.filter((c) => c.state === "on").length}/7` });
      }
    }
  }
  if (o.onAdd) {
    const add = card.createDiv({ cls: "hg-radd", text: tr("＋ 새 습관 추가") });
    add.setAttr("aria-label", tr("이 루틴에 새 습관 추가"));
    add.addEventListener("click", () => { void o.onAdd?.(); });
    stopEditorGrab(add);
  }
  return card;
}
