import { Notice, Modal } from "obsidian";
import type { App } from "obsidian";
import { UNIT_HOURS, UNIT_MINUTES, UNIT_PAGES, WD_ORDER } from "../constants";
import { DAY_NAMES, tr, unitLabel } from "../i18n";
import { addDays, fmt, toDate } from "../dates";
import { daysLabel, fmtNum } from "../format";

export type NewHabitKind = "check" | "measure" | "items" | "routine";
export interface NewHabitResult {
  name: string; kind: NewHabitKind; unit: string; goal: number; start: string; freq: number; days: number[]; period: number;
  /** 넣을 루틴 이름 ("" = 안 넣음). newRoutine이면 아직 없는 새 루틴 */
  routine: string; newRoutine: boolean;
  /** 종류가 루틴일 때 묶을 습관 이름 */
  members: string[];
}
export interface NewHabitContext {
  routines: string[];
  habits: { name: string; routine: string }[];
  /** 창을 열 때 미리 골라 둘 루틴 */
  routine?: string;
}
interface NewHabitState {
  name: string; kind: NewHabitKind; unit: string; customUnit: string; goalH: string; goalM: string; goalN: string;
  freq: number; mode: "count" | "days"; days: number[]; period: number; customPeriod: boolean; start: string;
  routine: string; newRoutine: boolean; members: string[];
}

// 새 습관 만들기 창
export class NewHabitModal extends Modal {
  private onSubmit: (r: NewHabitResult) => void | Promise<void>;
  private ctx: NewHabitContext;
  constructor(app: App, onSubmit: (r: NewHabitResult) => void | Promise<void>, ctx?: NewHabitContext) { super(app); this.onSubmit = onSubmit; this.ctx = ctx || { routines: [], habits: [] }; }
  onOpen() {
    const { contentEl } = this;
    contentEl.addClass("hg-nh");
    this.titleEl.setText(tr("새 습관"));
    const S: NewHabitState = { name: "", kind: "check", unit: UNIT_HOURS, customUnit: "", goalH: "", goalM: "", goalN: "", freq: 0, mode: "count", days: [], period: 0, customPeriod: false, start: "", routine: this.ctx.routine || "", newRoutine: false, members: [] };
    const ctx = this.ctx;
    const today = new Date();
    S.start = fmt(today);
    const md = (d: Date) => `${d.getMonth() + 1}/${d.getDate()}`;
    const unitName = () => (S.unit === "직접" ? S.customUnit.trim() : S.unit);
    const goalValue = () => {
      const u = unitName();
      if (u === UNIT_HOURS) return (parseInt(S.goalH, 10) || 0) + (parseInt(S.goalM, 10) || 0) / 60;
      if (u === UNIT_MINUTES) return (parseInt(S.goalH, 10) || 0) * 60 + (parseInt(S.goalM, 10) || 0);
      return parseFloat(S.goalN) || 0;
    };
    const goalText = () => {
      const u = unitName(), v = goalValue();
      if (!v) return "";
      if (u === UNIT_HOURS || u === UNIT_MINUTES) { const mins = u === UNIT_HOURS ? Math.round(v * 60) : Math.round(v); const H = Math.floor(mins / 60), M = mins % 60; return [H ? tr("{0}시간", H) : "", M ? tr("{0}분", M) : ""].filter(Boolean).join(" "); }
      return `${fmtNum(v)}${u}`;
    };

    const lab = (parent: HTMLElement, text: string, hint?: string) => {
      const r = parent.createDiv({ cls: "hg-nh-label" });
      r.createSpan({ text });
      if (hint) r.createSpan({ cls: "hg-nh-hint", text: hint });
    };

    // 이름
    const nameBox = contentEl.createDiv({ cls: "hg-nh-sec" });
    lab(nameBox, tr("이름"));
    const nameIn = nameBox.createEl("input", { type: "text", cls: "hg-nh-input", attr: { placeholder: tr("예: 공부") } });
    nameIn.addEventListener("input", () => { S.name = nameIn.value.trim(); sum(); });
    window.setTimeout(() => nameIn.focus(), 50);

    const body = contentEl.createDiv({ cls: "hg-nh-body" });
    const sumBox = contentEl.createDiv({ cls: "hg-nh-sum" });
    const btns = contentEl.createDiv({ cls: "hg-modal-btns" });
    btns.createEl("button", { text: tr("취소") }).addEventListener("click", () => this.close());
    const ok = btns.createEl("button", { cls: "mod-cta", text: tr("만들기") });

    const sum = () => {
      sumBox.empty();
      sumBox.createDiv({ cls: "hg-nh-sumt", text: tr("이렇게 만들어져요") });
      const parts: string[] = [];
      if (S.kind === "routine") {
        parts.push(tr("루틴"), S.members.length ? tr("습관 {0}개", S.members.length) : tr("습관 없음"));
        const line = sumBox.createDiv({ cls: "hg-nh-sumline" });
        line.createEl("b", { text: S.name || tr("이름") });
        line.createSpan({ text: parts.join(" · ") });
        return;
      }
      if (S.kind === "measure") { const g = goalText(); parts.push(g ? tr("하루 {0}", g) : tr("{0} 기록", unitLabel(unitName()) || tr("단위"))); }
      else if (S.kind === "items") parts.push(tr("항목 기록"));
      else parts.push(tr("기본"));
      parts.push(S.mode === "days" && S.days.length && S.days.length < 7 ? daysLabel(S.days) : (S.mode === "count" && S.freq ? tr("주 {0}회", S.freq) : tr("매일")));
      if (S.period > 0 && S.kind !== "measure") parts.push(tr("{0}일 챌린지", S.period));
      if (S.routine) parts.push(S.routine);
      const line = sumBox.createDiv({ cls: "hg-nh-sumline" });
      line.createEl("b", { text: S.name || tr("이름") });
      line.createSpan({ text: parts.join(" · ") });
    };

    const chip = (parent: HTMLElement, text: string, on: boolean, fn: () => void, disabled?: boolean) => {
      const c = parent.createEl("button", { cls: "hg-nh-chip" + (on ? " is-on" : "") + (disabled ? " is-disabled" : ""), text });
      if (!disabled) c.addEventListener("click", fn);
      return c;
    };
    const numIn = (parent: HTMLElement, key: "goalH" | "goalM" | "goalN", ph: string, w?: string) => {
      const i = parent.createEl("input", { type: "number", cls: "hg-nh-num", attr: { min: "0", inputmode: "numeric", placeholder: ph || "" } });
      i.value = S[key] || "";
      if (w) i.style.width = w;
      i.addEventListener("input", () => { S[key] = i.value; sum(); });
      return i;
    };

    const draw = () => {
      body.empty();
      // 종류
      const ks = body.createDiv({ cls: "hg-nh-sec" });
      lab(ks, tr("종류"));
      const kinds: [NewHabitKind, string, string][] = [
        ["check", tr("기본"), tr("했는지만 체크해요 · 예: 영양제 먹기")],
        ["measure", tr("양 기록"), tr("시간·쪽·km처럼 양을 적어요 · 예: 공부 2시간")],
        ["items", tr("항목 기록"), tr("이 습관 안에서 한 것을 하나씩 적어요 · 예: 운동 → 스쿼트, 플랭크")],
        ["routine", tr("루틴 (묶음)"), tr("여러 습관을 한 카드로 묶어요 · 예: 아침 루틴 → 목 풀기, 물 한 잔")],
      ];
      for (const [k, t, sub] of kinds) {
        const card = ks.createDiv({ cls: "hg-nh-kind" + (S.kind === k ? " is-on" : "") });
        const head = card.createDiv({ cls: "hg-nh-khead" });
        head.createSpan({ cls: "hg-nh-radio" });
        head.createSpan({ cls: "hg-nh-ktitle", text: t });
        card.createDiv({ cls: "hg-nh-ksub", text: sub });
        head.addEventListener("click", () => { S.kind = k; draw(); });
        card.querySelector(".hg-nh-ksub")?.addEventListener("click", () => { S.kind = k; draw(); });
        if (k === "measure" && S.kind === "measure") {
          const ex = card.createDiv({ cls: "hg-nh-extra" });
          lab(ex, tr("단위"));
          const row = ex.createDiv({ cls: "hg-nh-chips" });
          for (const u of [UNIT_HOURS, UNIT_PAGES, "km"]) chip(row, unitLabel(u), S.unit === u, () => { S.unit = u; draw(); });
          chip(row, tr("직접 입력 +"), S.unit === "직접", () => { S.unit = "직접"; draw(); });
          if (S.unit === "직접") {
            const ci = ex.createEl("input", { type: "text", cls: "hg-nh-input", attr: { placeholder: tr("예: 잔, 문제, 장") } });
            ci.value = S.customUnit;
            ci.addEventListener("input", () => { S.customUnit = ci.value; sum(); });
            window.setTimeout(() => ci.focus(), 30);
          }
          lab(ex, tr("하루 목표"), tr("비워도 돼요"));
          const g = ex.createDiv({ cls: "hg-nh-goal" });
          const u = unitName();
          if (u === UNIT_HOURS || u === UNIT_MINUTES) {
            numIn(g, "goalH", "0", "64px"); g.createSpan({ text: tr("시간") });
            numIn(g, "goalM", "0", "64px"); g.createSpan({ text: tr("분") });
          } else {
            numIn(g, "goalN", "0", "84px"); g.createSpan({ text: u || "" });
          }
        }
      }
      nameIn.placeholder = S.kind === "routine" ? tr("예: 아침 루틴") : tr("예: 공부");
      if (S.kind === "routine") { drawMembers(); sum(); return; }
      // 얼마나 자주
      const fs = body.createDiv({ cls: "hg-nh-sec" });
      lab(fs, tr("얼마나 자주"), tr("달마다 바꿀 수 있어요"));
      const mr = fs.createDiv({ cls: "hg-nh-chips" });
      chip(mr, tr("주 횟수"), S.mode === "count", () => { S.mode = "count"; draw(); });
      chip(mr, tr("요일 지정"), S.mode === "days", () => { S.mode = "days"; draw(); });
      const fr = fs.createDiv({ cls: "hg-nh-chips" });
      if (S.mode === "count") {
        chip(fr, tr("매일"), S.freq === 0, () => { S.freq = 0; draw(); });
        for (let n = 1; n <= 6; n++) chip(fr, tr("주 {0}회", n), S.freq === n, () => { S.freq = n; draw(); });
      } else {
        for (const d of WD_ORDER) chip(fr, DAY_NAMES[d], S.days.includes(d), () => { S.days = S.days.includes(d) ? S.days.filter((x) => x !== d) : [...S.days, d]; draw(); });
        fs.createDiv({ cls: "hg-nh-note", text: tr("고른 요일 수만큼 하면 그 주는 달성이에요. 쉬는 날에 해도 기록은 남아요.") });
      }
      // 기간
      const ps = body.createDiv({ cls: "hg-nh-sec" });
      const noPeriod = S.kind === "measure";
      lab(ps, tr("기간"), noPeriod ? tr("양 기록은 아직 기간을 정할 수 없어요") : tr("정하면 챌린지가 돼요"));
      const pr = ps.createDiv({ cls: "hg-nh-chips" });
      chip(pr, tr("없음"), !noPeriod && S.period === 0 && !S.customPeriod, () => { S.period = 0; S.customPeriod = false; draw(); }, noPeriod);
      for (const n of [30, 66, 100]) chip(pr, tr("{0}일", n), !noPeriod && S.period === n && !S.customPeriod, () => { S.period = n; S.customPeriod = false; draw(); }, noPeriod);
      chip(pr, tr("직접 입력 +"), !noPeriod && S.customPeriod, () => { S.customPeriod = true; draw(); }, noPeriod);
      if (!noPeriod && S.customPeriod) {
        const r = ps.createDiv({ cls: "hg-nh-goal" });
        const i = r.createEl("input", { type: "number", cls: "hg-nh-num", attr: { min: "1", inputmode: "numeric", placeholder: tr("예: 21") } });
        i.addClass("hg-nh-num-wide");
        if (S.period) i.value = String(S.period);
        i.addEventListener("input", () => { S.period = parseInt(i.value, 10) || 0; sum(); });
        r.createSpan({ text: tr("일") });
        window.setTimeout(() => i.focus(), 30);
      }
      const startD = toDate(S.start);
      if (!noPeriod && S.period > 0) ps.createDiv({ cls: "hg-nh-note", text: tr("시작 {0} · 끝 {1} · 챌린지 카드로 보여요", md(startD), md(addDays(startD, S.period - 1))) });
      // 시작일
      const ss = body.createDiv({ cls: "hg-nh-sec" });
      lab(ss, tr("시작일"), tr("이 날부터 기록해요"));
      const sin = ss.createEl("input", { type: "date", cls: "hg-nh-input hg-nh-date" });
      sin.value = S.start;
      sin.addEventListener("change", () => { S.start = sin.value || fmt(today); draw(); });
      // 루틴에 넣기 (선택)
      const rs = body.createDiv({ cls: "hg-nh-sec" });
      lab(rs, tr("루틴에 넣기"), tr("선택 · 안 넣어도 돼요"));
      const rr = rs.createDiv({ cls: "hg-nh-chips" });
      chip(rr, tr("없음"), !S.newRoutine && !S.routine, () => { S.routine = ""; S.newRoutine = false; draw(); });
      for (const r of ctx.routines) chip(rr, r, !S.newRoutine && S.routine === r, () => { S.routine = r; S.newRoutine = false; draw(); });
      chip(rr, tr("새 루틴 +"), S.newRoutine, () => { S.newRoutine = true; S.routine = ""; draw(); });
      if (S.newRoutine) {
        const ni = rs.createEl("input", { type: "text", cls: "hg-nh-input", attr: { placeholder: tr("예: 아침 루틴") } });
        ni.value = S.routine;
        ni.addEventListener("input", () => { S.routine = ni.value.trim(); sum(); });
        window.setTimeout(() => ni.focus(), 30);
      }
      sum();
    };

    // 종류가 루틴일 때: 묶을 습관 고르기
    const drawMembers = () => {
      const ms = body.createDiv({ cls: "hg-nh-sec" });
      lab(ms, tr("묶을 습관"), tr("나중에 더 넣거나 뺄 수 있어요"));
      const box = ms.createDiv({ cls: "hg-nh-mem" });
      if (!ctx.habits.length) box.createDiv({ cls: "hg-nh-note", text: tr("아직 묶을 습관이 없어요. 루틴을 만든 뒤 카드의 '새 습관 추가'로 넣을 수 있어요.") });
      for (const h of ctx.habits) {
        const locked = !!h.routine;
        const on = S.members.includes(h.name);
        const row = box.createDiv({ cls: "hg-nh-memrow" + (locked ? " is-locked" : "") });
        row.createSpan({ cls: "hg-nh-box" + (on ? " is-on" : ""), text: on ? "✓" : "" });
        row.createSpan({ cls: "hg-nh-memname", text: h.name });
        if (locked) row.createSpan({ cls: "hg-nh-hint", text: tr("{0}에 있음", h.routine) });
        else row.addEventListener("click", () => { S.members = on ? S.members.filter((x) => x !== h.name) : [...S.members, h.name]; draw(); });
      }
      ms.createDiv({ cls: "hg-nh-note", text: tr("빈도와 기간은 묶은 습관마다 따로 정해요. 습관 하나는 루틴 하나에만 들어가요.") });
    };

    ok.addEventListener("click", () => {
      if (!S.name) { new Notice(tr("이름을 적어 주세요")); nameIn.focus(); return; }
      if (S.kind === "measure" && !unitName()) { new Notice(tr("단위를 적어 주세요")); return; }
      this.close();
      void this.onSubmit({
        routine: S.kind === "routine" ? "" : S.routine, newRoutine: S.kind !== "routine" && S.newRoutine && !!S.routine, members: S.kind === "routine" ? S.members : [],
        name: S.name, kind: S.kind,
        unit: S.kind === "measure" ? unitName() : "",
        goal: S.kind === "measure" ? goalValue() : 0,
        start: S.start,
        freq: S.mode === "count" ? S.freq : 0, days: S.mode === "days" && S.days.length > 0 && S.days.length < 7 ? S.days : [], period: S.kind === "measure" || S.kind === "routine" ? 0 : (S.period > 0 ? S.period : 0),
      });
    });
    draw();
  }
  onClose() { this.contentEl.empty(); }
}
