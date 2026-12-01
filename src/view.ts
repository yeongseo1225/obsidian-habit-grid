import { MarkdownRenderChild, normalizePath } from "obsidian";
import type { Events, TAbstractFile } from "obsidian";
import type { HabitGridPlugin } from "./plugin";
import type { BlockOptions, CardOpts, CompactOpts, DateStr, Habit, RoutineInfo, RoutineOpts, TodayOpts } from "./types";
import { tr } from "./i18n";
import { addDays, fmt, toDate, weekStartOf } from "./dates";
import { goalForMonth } from "./stats";
import { parseBlock } from "./parse";
import { iconifyNav, stopEditorGrab } from "./ui";
import { renderHabit } from "./render/habit";
import { renderArchiveRow, renderCompact } from "./render/compact";
import { renderTodayBar } from "./render/today";
import { renderRoutineCard, routineGridBody } from "./render/routine";
import { buildUnits, routineStats } from "./routines";

type ViewName = "main" | "detail" | "archive" | "archdetail" | "routine";

export class HabitView extends MarkdownRenderChild {
  plugin: HabitGridPlugin;
  opts: BlockOptions;
  timer: number | null = null;
  years: Record<string, number> = {};
  months: Record<string, Date | undefined> = {};
  weekAnchors: Record<string, Date | undefined> = {};
  selDays: Record<string, DateStr> = {};
  view: ViewName = "main";
  openKey: string | null = null;
  mainYear: number | null = null;
  halfOffset = 0;
  /** 습관 상세를 루틴 상세에서 열었다면 그 루틴의 key (뒤로가기가 루틴으로 돌아간다) */
  from: string | null = null;
  routineList: RoutineInfo[] = [];
  routineYears: Record<string, number> = {};
  todayClosed = new Set<string>();

  constructor(plugin: HabitGridPlugin, el: HTMLElement, source: string) {
    super(el);
    this.plugin = plugin;
    this.opts = parseBlock(source);
  }

  get folderPath() { return normalizePath(this.opts.folder || this.plugin.prefs.folder); }

  onload() {
    void this.render();
    const v = this.plugin.app.vault;
    const maybe = (f: TAbstractFile) => { if (f && f.path && f.path.startsWith(this.folderPath + "/")) this.schedule(); };
    this.registerEvent(v.on("modify", maybe));
    this.registerEvent(v.on("create", maybe));
    this.registerEvent(v.on("delete", maybe));
    this.registerEvent(v.on("rename", (f: TAbstractFile, old: string) => { maybe(f); if (old && old.startsWith(this.folderPath + "/")) this.schedule(); }));
    this.registerEvent(this.plugin.app.metadataCache.on("changed", maybe));
    this.registerEvent((this.plugin.app.workspace as unknown as Events).on("habit-grid:refresh", () => this.schedule()));
    this.register(() => { if (this.timer != null) window.clearTimeout(this.timer); });
  }

  schedule() {
    if (this.timer != null) window.clearTimeout(this.timer);
    this.timer = window.setTimeout(() => { void this.render(); }, 250);
  }

  // 상세·읽기 전용 상세에서 쓰는 전체 카드 (예전 카드 그대로)
  fullCard(wrap: HTMLElement, h: Habit, colorOf: (h: Habit) => string, readonly: boolean, noMore: boolean) {
    const settings = this.plugin.prefs;
    const key = h.key;
    // 노트에 year: 2025 또는 year: this(올해)라고 적으면 그 해로 고정하고 해 넘기기 버튼은 숨겨요
    const fixedYear = this.opts.year === "this" ? new Date().getFullYear() : this.opts.year || 0;
    const common = {
      color: colorOf(h),
      onColor: (evt: MouseEvent) => this.plugin.openColorMenu(evt, h.target, h.kind === "measure" ? h.unit : "", h.color),
      weeks: this.opts.weeks || 20,
      range: this.opts.weeks && !fixedYear ? "recent" as const : "year" as const,
      year: fixedYear || this.years[key],
      yearFixed: !!fixedYear,
      onYear: (y: number) => { this.years[key] = y; void this.render(); },
      mode: ((settings.modes || {})[h.name] === "month") ? "month" as const : "year" as const,
      onMode: (m: "year" | "month") => { settings.modes = { ...settings.modes, [h.name]: m }; void this.plugin.saveSettings(); void this.render(); },
      monthAnchor: this.months[key],
      weekAnchor: this.weekAnchors[key],
      onNav: (delta: number) => {
        const now = new Date();
        const cur = this.months[key] || new Date(now.getFullYear(), now.getMonth(), 1);
        this.months[key] = delta === 0 ? undefined : new Date(cur.getFullYear(), cur.getMonth() + delta, 1);
        void this.render();
      },
      weekStart: settings.weekStart,
      onMore: (evt: MouseEvent) => this.plugin.openHabitMenu(evt, h),
      freqs: h.freqs, freqsRaw: h.freqsRaw, days: h.days,
      period: h.kind === "check" ? h.period : null,
      onExtend: (n: number) => this.plugin.extendPeriod(h, n),
      onPeriod: (evt: MouseEvent) => this.plugin.openPeriodMenu(evt, h),
      onArchive: () => this.plugin.setArchived(h, true),
      itemsOf: h.items ? (ds: string) => h.items?.get(ds) || [] : null,
      itemsAll: h.items || null,
      selDay: this.selDays[key],
      onGoals: (yr: number) => this.plugin.openGoals(h, yr),
      goalsFolded: !!(settings.goalsFolded || {})[h.name],
      onFoldGoals: (v: boolean) => { settings.goalsFolded = { ...settings.goalsFolded, [h.name]: v }; void this.plugin.saveSettings(); void this.render(); },
      onWeekNav: (delta: number) => {
        const now = weekStartOf(new Date(), settings.weekStart);
        const cur = this.weekAnchors[key] || now;
        const next = delta === 0 ? undefined : addDays(cur, delta * 7);
        this.weekAnchors[key] = next && fmt(next) === fmt(now) ? undefined : next;
        void this.render();
      },
    };
    let o: CardOpts;
    if (h.kind === "check") {
      o = {
        ...common,
        onToggle: settings.clickToToggle ? (ds: string, on: boolean) => this.plugin.recordCheck(h, ds, on) : null,
        onSelect: h.items ? (ds: string) => { this.selDays[key] = ds; void this.render(); } : null,
      };
    } else {
      o = {
        ...common, measure: true, unit: h.unit, entries: h.entries, monthGoals: h.monthGoals,
        onValue: (ds: string, cur: number) => this.plugin.askValue(h.target, ds, cur, h.unit, goalForMonth(h.monthGoals, ds.slice(0, 7))),
        onMonthGoal: (mk: string, cur: number) => this.plugin.askMonthGoal(h.target, mk, cur, h.unit),
      };
    }
    if (readonly) {
      o.onColor = o.onMore = o.onToggle = o.onSelect = o.onValue = o.onMonthGoal = o.onGoals = o.onPeriod = o.onExtend = o.onArchive = null;
    }
    if (noMore) o.onMore = null;
    return renderHabit(wrap, h.name, h.set, o);
  }

  // 오늘 줄(일간·주간)을 그릴 때 쓰는 값과 동작
  todayOpts(colorOf: (h: Habit) => string, today: Date, mode: "day" | "week", toggle: boolean): TodayOpts {
    const settings = this.plugin.prefs;
    return {
      colorOf,
      weekStart: settings.weekStart,
      mode,
      collapsed: !!settings.todayCollapsed,
      onCollapse: () => { settings.todayCollapsed = !settings.todayCollapsed; void this.plugin.saveSettings().then(() => this.plugin.app.workspace.trigger("habit-grid:refresh")); },
      onMode: toggle ? (m: "day" | "week") => { settings.todayMode = m; void this.plugin.saveSettings().then(() => this.plugin.app.workspace.trigger("habit-grid:refresh")); } : null,
      onCheck: (h: Habit, ds: string) => this.plugin.recordCheck(h, ds, !h.set.has(ds)),
      onItems: (h: Habit, ds: string) => this.plugin.openItems(h, ds),
      routines: new Map(this.routineList.map((r) => [r.name, r.color || this.opts.color || settings.color])),
      routineOpen: (name: string) => !this.todayClosed.has(name),
      onRoutineToggle: (name: string) => { if (this.todayClosed.has(name)) this.todayClosed.delete(name); else this.todayClosed.add(name); void this.render(); },
      onValue: (h: Habit, ds: string) => (h.kind === "measure" ? this.plugin.askValue(h.target, ds, h.entries.get(ds) || 0, h.unit, goalForMonth(h.monthGoals, ds.slice(0, 7))) : undefined),
    };
  }

  settingsMode(): "day" | "week" { return this.plugin.prefs.todayMode === "week" ? "week" : "day"; }

  async render() {
    const settings = this.plugin.prefs;
    const el = this.containerEl;
    const wrap = createDiv({ cls: "hg-wrap" + (this.opts.habits ? "" : " hg-v24") });
    const loaded = await this.plugin.loadHabits(this.folderPath, this.opts.habits);
    const habits = loaded ? loaded.filter((h) => !h.archived) : null;
    this.routineList = this.plugin.loadRoutines(this.folderPath);
    const archived = loaded ? loaded.filter((h) => h.archived) : [];

    if (habits === null) {
      wrap.createDiv({ cls: "hg-empty", text: tr("'{0}' 폴더를 찾을 수 없어요.", this.folderPath) });
      el.empty(); el.appendChild(wrap);
      return;
    }

    const today = new Date();
    const colorOf = (h: Habit) => h.color || this.opts.color || settings.color;

    if (this.opts.view) {
      // 노트에 ```habit view: day|week|today``` 처럼 적으면 오늘 줄(일간·주간)만 보여요. today는 전환 버튼이 있어요
      const v = this.opts.view;
      if (habits.length) renderTodayBar(wrap, habits, today, this.todayOpts(colorOf, today, v === "today" ? this.settingsMode() : v, v === "today"));
      else wrap.createDiv({ cls: "hg-empty", text: tr("진행 중인 습관이 없어요.") });
    } else if (this.opts.habits) {
      // 노트에 ```habit 습관: 이름``` 처럼 직접 고른 경우: 대시보드처럼 히트맵 요약 카드만 보여 주고, 누르면 자세히 봐요
      if (this.view === "detail" && !habits.find((x) => x.key === this.openKey)) this.view = "main";
      if (this.view === "detail") this.renderDetail(wrap, habits, [], colorOf);
      else {
        if (!habits.length) wrap.createDiv({ cls: "hg-empty", text: tr("아직 기록된 습관이 없어요.") });
        const r = this.embedRange(today);
        for (const h of habits) renderCompact(wrap, h, this.compactOpts(h, colorOf, today, r.mode, r.start, r.end, r.text));
      }
    } else {
      if (this.view === "detail" && !habits.find((x) => x.key === this.openKey)) this.view = "main";
      if (this.view === "archdetail" && !archived.find((x) => x.key === this.openKey)) this.view = "archive";
      if (this.view === "routine" && !this.routineList.find((x) => x.key === this.openKey)) this.view = "main";
      if (this.view === "routine") this.renderRoutineDetail(wrap, habits, colorOf, today);
      else if (this.view === "detail" || this.view === "archdetail") this.renderDetail(wrap, habits, archived, colorOf);
      else if (this.view === "archive") this.renderArchive(wrap, archived, colorOf, today);
      else this.renderMain(wrap, habits, archived, colorOf, today);
    }

    el.empty();
    el.appendChild(wrap);
    iconifyNav(wrap);
  }

  go(view: ViewName, key?: string, from?: string) {
    this.view = view;
    this.openKey = key || null;
    this.from = from || null;
    void this.render();
  }

  // 상세·보관함 맨 위 줄: [‹ 목록] 가운데 이름 [⋯]
  backBar(wrap: HTMLElement, label: string, onBack: () => void, mid?: string, color?: string, onMore?: ((evt: MouseEvent) => void) | null) {
    const bar = wrap.createDiv({ cls: "hg-backbar" });
    if (color) bar.style.setProperty("--hg-on", color);
    const left = bar.createDiv({ cls: "hg-bb-left" });
    const back = left.createEl("button", { cls: "hg-backbtn", text: `‹ ${label}` });
    back.setAttr("aria-label", tr("{0}으로 돌아가기", label));
    back.addEventListener("click", onBack);
    stopEditorGrab(back);
    const t = bar.createDiv({ cls: "hg-bartitle" });
    if (color) t.createSpan({ cls: "hg-dot is-done" });
    t.createSpan({ text: mid || "" });
    const right = bar.createDiv({ cls: "hg-bb-right" });
    if (onMore) {
      const m = right.createEl("button", { cls: "hg-circbtn", text: "⋯" });
      m.setAttr("aria-label", tr("더 보기"));
      m.addEventListener("click", (evt: MouseEvent) => onMore(evt));
      stopEditorGrab(m);
    }
  }

  // 요약 카드(히트맵)에 넘기는 값과 동작. 카드를 누르면 상세로 가요
  compactOpts(h: Habit, colorOf: (h: Habit) => string, today: Date, mode: "year" | "half", rangeStart: Date, rangeEnd: Date, rangeText: string): CompactOpts {
    const settings = this.plugin.prefs;
    const isCurrent = today >= rangeStart && today <= rangeEnd;
    return {
      color: colorOf(h), today, weekStart: settings.weekStart, mode, rangeStart, rangeEnd, rangeText,
      isCurrent, refDate: isCurrent ? today : rangeEnd,
      onColor: (evt: MouseEvent) => this.plugin.openColorMenu(evt, h.target, h.kind === "measure" ? h.unit : "", h.color),
      onOpen: () => this.go("detail", h.key),
      onMore: (evt: MouseEvent) => this.plugin.openHabitMenu(evt, h),
      onGoals: (yr: number) => this.plugin.openGoals(h, yr),
      onToggle: (h.kind === "check" && settings.clickToToggle) ? (ds: string, on: boolean) => this.plugin.recordCheck(h, ds, on) : null,
      onValue: h.kind === "measure" ? (ds: string, cur: number) => this.plugin.askValue(h.target, ds, cur, h.unit, goalForMonth(h.monthGoals, ds.slice(0, 7))) : null,
      onPeriod: (evt: MouseEvent) => this.plugin.openPeriodMenu(evt, h),
      onExtend: (n: number) => this.plugin.extendPeriod(h, n),
      onArchive: () => this.plugin.setArchived(h, true),
    };
  }

  // 루틴 카드에 넘기는 값과 동작
  routineOpts(r: RoutineInfo, today: Date, mode: "year" | "half", rangeStart: Date, rangeEnd: Date, rangeText: string): RoutineOpts {
    const settings = this.plugin.prefs;
    const isCurrent = today >= rangeStart && today <= rangeEnd;
    return {
      color: r.color || this.opts.color || settings.color, today, weekStart: settings.weekStart, mode, rangeStart, rangeEnd, rangeText,
      isCurrent, refDate: isCurrent ? today : rangeEnd,
      onColor: (evt: MouseEvent) => this.plugin.openColorMenu(evt, r.file, "", r.color),
      onOpen: () => this.go("routine", r.key),
      onMore: (evt: MouseEvent) => this.plugin.openRoutineMenu(evt, r),
      folded: !!(settings.routineFolded || {})[r.name],
      onFold: (v: boolean) => { settings.routineFolded = { ...settings.routineFolded, [r.name]: v }; void this.plugin.saveSettings(); void this.render(); },
      onAdd: () => this.plugin.newHabit(r.name),
      onCell: (h: Habit, ds: string) => this.cellClick(h, ds),
      onKid: (h: Habit) => this.go("detail", h.key, r.key),
    };
  }

  // 세부 습관 칸을 눌렀을 때: 체크는 켜고 끄고, 양은 값을 묻고, 항목 기록은 항목을 고른다 (오늘 줄과 같은 동작)
  cellClick(h: Habit, ds: DateStr): void | Promise<unknown> {
    if (h.kind !== "check") return this.plugin.askValue(h.target, ds, h.entries.get(ds) || 0, h.unit, goalForMonth(h.monthGoals, ds.slice(0, 7)));
    if (h.isItems && h.set.has(ds)) return this.plugin.openItems(h, ds);
    return this.plugin.recordCheck(h, ds, !h.set.has(ds));
  }

  // 노트 코드 블록의 보여줄 기간: year: 2025 / this, weeks: 20, 없으면 올해
  embedRange(today: Date): { mode: "year" | "half"; start: Date; end: Date; text: string } {
    const fixed = this.opts.year === "this" ? today.getFullYear() : this.opts.year || 0;
    if (!fixed && this.opts.weeks) {
      const start = addDays(today, -this.opts.weeks * 7 + 1);
      return { mode: "half" as const, start, end: today, text: tr("최근 {0}주", this.opts.weeks) };
    }
    const year = fixed || today.getFullYear();
    return { mode: "year" as const, start: new Date(year, 0, 1), end: new Date(year, 11, 31), text: tr("{0}년", year) };
  }

  renderMain(wrap: HTMLElement, habits: Habit[], archived: Habit[], colorOf: (h: Habit) => string, today: Date) {
    const settings = this.plugin.prefs;
    const mode: "year" | "half" = settings.gridMode === "half" ? "half" : "year";

    // 가장 오래된 기록 (그 앞으로는 못 넘기게)
    let earliest = "";
    for (const h of habits) for (const ds of h.set) if (!earliest || ds < earliest) earliest = ds;

    let rangeStart: Date, rangeEnd: Date, label: string, rangeText: string, canPrev: boolean, atNow: boolean, onPrev: () => void, onNext: () => void, onNow: () => void;
    if (mode === "year") {
      const cur = today.getFullYear();
      const year = this.mainYear || cur;
      rangeStart = new Date(year, 0, 1); rangeEnd = new Date(year, 11, 31);
      label = `${year}`; rangeText = tr("{0}년", year);
      atNow = year >= cur;
      canPrev = true;
      onPrev = () => { this.mainYear = year - 1; };
      onNext = () => { this.mainYear = year + 1 >= cur ? null : year + 1; };
      onNow = () => { this.mainYear = null; };
    } else {
      const off = this.halfOffset || 0;
      const endIdx = today.getFullYear() * 12 + today.getMonth() - 6 * off;
      const startIdx = endIdx - 5;
      const sy = Math.floor(startIdx / 12), sm = startIdx % 12, ey = Math.floor(endIdx / 12), em = endIdx % 12;
      rangeStart = new Date(sy, sm, 1);
      rangeEnd = off === 0 ? today : new Date(ey, em + 1, 0);
      label = sy === ey ? `${sy}.${sm + 1} – ${em + 1}` : `${sy}.${sm + 1} – ${ey}.${em + 1}`;
      rangeText = label;
      atNow = off === 0;
      canPrev = true;
      onPrev = () => { this.halfOffset = off + 1; };
      onNext = () => { this.halfOffset = Math.max(0, off - 1); };
      onNow = () => { this.halfOffset = 0; };
    }

    // 맨 위: ‹ 2026 › 와 보관함 버튼
    const bar = wrap.createDiv({ cls: "hg-topbar hg-maintop" });
    const nav = bar.createDiv({ cls: "hg-yearnav" });
    const btn = (text: string, aria: string, enabled: boolean, fn: () => void) => {
      const b = nav.createEl("button", { cls: "hg-yearbtn", text });
      b.setAttr("aria-label", aria);
      stopEditorGrab(b);
      if (!enabled) b.addClass("is-disabled");
      else b.addEventListener("click", () => { fn(); void this.render(); });
    };
    btn("‹", mode === "year" ? tr("이전 해") : tr("이전 6개월"), canPrev, onPrev);
    nav.createSpan({ cls: "hg-year hg-year-wide", text: label });
    btn("›", mode === "year" ? tr("다음 해") : tr("다음 6개월"), !atNow, onNext);
    const now = nav.createSpan({ cls: "hg-yearbtn hg-thisyear" + (atNow ? " is-ghost" : ""), text: tr("올해") });
    if (!atNow) now.addEventListener("click", () => { onNow(); void this.render(); });
    stopEditorGrab(now);
    const rbar = bar.createDiv({ cls: "hg-rbar" });
    const ab = rbar.createEl("button", { cls: "hg-archbtn" });
    ab.createSpan({ text: tr("보관함") });
    ab.createSpan({ cls: "hg-archn", text: String(archived.length) });
    ab.setAttr("aria-label", tr("보관함 열기"));
    ab.addEventListener("click", () => this.go("archive"));
    stopEditorGrab(ab);

    // 오늘 줄
    if (habits.length) renderTodayBar(wrap, habits, today, this.todayOpts(colorOf, today, this.settingsMode(), true));
    else wrap.createDiv({ cls: "hg-empty", text: tr("진행 중인 습관이 없어요.") });

    // 기간이 정해진 습관(66일 등)은 보고 있는 기간과 겹칠 때만 보여요
    const rsStr = fmt(rangeStart), reStr = fmt(rangeEnd);
    const todayInRange = today >= rangeStart && today <= rangeEnd;
    const visible = habits.filter((h) => {
      // 시작 전(첫 기록보다 앞선 기간)에는 보여주지 않는다
      let first = "";
      for (const ds of (h.kind === "measure" ? [...h.entries].filter(([, v]) => v > 0).map(([d]) => d) : h.set)) if (!first || ds < first) first = ds;
      if (h.period && h.period.start && (!first || h.period.start < first)) first = h.period.start;
      if (first ? first > reStr : !todayInRange) return false;
      if (h.kind !== "check" || !h.period) return true;
      const endStr = fmt(addDays(toDate(h.period.start), h.period.days - 1));
      return h.period.start <= reStr && endStr >= rsStr;
    });
    // 루틴에 묶인 습관은 보이는 기간과 상관없이 루틴 카드 안에 모으고, 나머지는 하나씩 카드로 보여요
    const shown = new Set(visible);
    const inRoutine = (h: Habit) => !!h.routine && this.routineList.some((r) => r.name === h.routine.normalize("NFC"));
    for (const u of buildUnits(habits.filter((h) => shown.has(h) || inRoutine(h)), this.routineList)) {
      if (u.kind === "habit") renderCompact(wrap, u.h, this.compactOpts(u.h, colorOf, today, mode, rangeStart, rangeEnd, rangeText));
      else renderRoutineCard(wrap, u.routine, u.kids, this.routineOpts(u.routine, today, mode, rangeStart, rangeEnd, rangeText));
    }

    const foot = wrap.createDiv({ cls: "hg-foot" });
    const add = foot.createDiv({ cls: "hg-add", text: tr("＋ 새 습관") });
    add.addEventListener("click", () => { void this.plugin.newHabit(); });
    stopEditorGrab(add);
    const rec = foot.createDiv({ cls: "hg-add", text: tr("지난 기록 채우기") });
    rec.addEventListener("click", () => this.plugin.openRecorder());
    stopEditorGrab(rec);
  }

  renderDetail(wrap: HTMLElement, habits: Habit[], archived: Habit[], colorOf: (h: Habit) => string) {
    const arch = this.view === "archdetail";
    const h = (arch ? archived : habits).find((x) => x.key === this.openKey);
    if (!h) return;
    const fromR = !arch && this.from ? this.routineList.find((x) => x.key === this.from) : undefined;
    this.backBar(wrap, arch ? tr("보관함") : fromR ? fromR.name : tr("목록"), () => (fromR ? this.go("routine", fromR.key) : this.go(arch ? "archive" : "main")), h.name, colorOf(h), arch ? null : (evt) => this.plugin.openHabitMenu(evt, h));
    if (arch) {
      const ban = wrap.createDiv({ cls: "hg-archbanner" });
      const lastDs = [...h.set].sort().pop();
      ban.createDiv({ cls: "hg-archbanner-t", text: tr("보관함에 있어요{0}\n기록은 그대로 보여요 (읽기 전용)", lastDs ? tr(" · 마지막 기록 {0}.{1}.{2}", lastDs.slice(0, 4), Number(lastDs.slice(5, 7)), Number(lastDs.slice(8, 10))) : "") });
      const b = ban.createEl("button", { cls: "hg-abtn2 is-primary", text: tr("다시 시작") });
      b.addEventListener("click", () => { void this.plugin.setArchived(h, false).then(() => this.go("main")); });
      stopEditorGrab(b);
    }
    this.fullCard(wrap, h, colorOf, arch, true);
  }

  // 루틴 상세: 통계 → 루틴 전체 격자 → 세부 습관 카드 → 새 습관 추가
  renderRoutineDetail(wrap: HTMLElement, habits: Habit[], colorOf: (h: Habit) => string, today: Date) {
    const r = this.routineList.find((x) => x.key === this.openKey);
    if (!r) return;
    const settings = this.plugin.prefs;
    const kids = habits.filter((h) => (h.routine || "").normalize("NFC") === r.name);
    const color = r.color || this.opts.color || settings.color;
    this.backBar(wrap, tr("목록"), () => this.go("main"), r.name, color, (evt) => this.plugin.openRoutineMenu(evt, r));
    const st = routineStats(kids, today);
    const year = this.routineYears[r.key] || today.getFullYear();
    const rs = new Date(year, 0, 1), re = new Date(year, 11, 31);
    const rsStr = fmt(rs), reStr = fmt(re);
    let fullDays = 0;
    for (const ds of st.full) if (ds >= rsStr && ds <= reStr) fullDays++;

    const stats = wrap.createDiv({ cls: "hg-stats" });
    stats.style.setProperty("--hg-on", color || "var(--interactive-accent)");
    const stat = (value: number | string, unit: string, label: string, accent?: boolean) => {
      const box = stats.createDiv({ cls: "hg-stat" + (accent ? " is-accent" : "") });
      const v = box.createDiv({ cls: "hg-stat-value" });
      v.createSpan({ text: String(value) });
      v.createSpan({ cls: "hg-stat-unit", text: unit });
      box.createDiv({ cls: "hg-stat-label", text: label });
    };
    stat(st.todayDone, `/${st.todayTotal}`, tr("오늘"), st.todayTotal > 0 && st.todayDone >= st.todayTotal);
    stat(st.weekPct, "%", tr("최근 7일 해낸 비율"));
    stat(fullDays, tr("일"), tr("{0}년 다 한 날", year));
    stat(st.streak, tr("일"), tr("다 한 날 연속"), st.streak > 0);

    const o = this.routineOpts(r, today, "year", rs, re, tr("{0}년", year));
    const card = wrap.createDiv({ cls: "hg-card hg-compact is-measure hg-routine" });
    if (color) card.style.setProperty("--hg-on", color);
    const head = card.createDiv({ cls: "hg-head" });
    head.createSpan({ cls: "hg-name", text: tr("루틴 전체") });
    const nav = head.createDiv({ cls: "hg-yearnav" });
    const yb = (text: string, aria: string, enabled: boolean, fn: () => void) => {
      const b = nav.createEl("button", { cls: "hg-yearbtn", text });
      b.setAttr("aria-label", aria);
      stopEditorGrab(b);
      if (!enabled) b.addClass("is-disabled"); else b.addEventListener("click", () => { fn(); void this.render(); });
    };
    yb("‹", tr("이전 해"), true, () => { this.routineYears[r.key] = year - 1; });
    nav.createSpan({ cls: "hg-year hg-year-wide", text: String(year) });
    yb("›", tr("다음 해"), year < today.getFullYear(), () => { this.routineYears[r.key] = year + 1; });
    if (kids.length) routineGridBody(card, r, kids, st, o);
    else card.createDiv({ cls: "hg-rempty", text: tr("아직 습관이 없어요. 아래 버튼으로 첫 습관을 넣어 보세요.") });

    wrap.createDiv({ cls: "hg-rsubtitle", text: tr("세부 습관 {0}", kids.length) });
    for (const h of kids) {
      const co = this.compactOpts(h, colorOf, today, "year", rs, re, tr("{0}년", year));
      renderCompact(wrap, h, { ...co, onOpen: () => this.go("detail", h.key, r.key) });
    }
    const add = wrap.createDiv({ cls: "hg-add hg-radd-lg", text: tr("＋ 이 루틴에 새 습관 추가") });
    add.addEventListener("click", () => { void this.plugin.newHabit(r.name); });
    stopEditorGrab(add);
  }

  renderArchive(wrap: HTMLElement, archived: Habit[], colorOf: (h: Habit) => string, today: Date) {
    this.backBar(wrap, tr("목록"), () => this.go("main"), tr("보관함"));
    wrap.createDiv({ cls: "hg-ainfo2 hg-aintro" + (archived.length ? "" : " is-empty"), text: archived.length ? tr("끝낸 습관 {0}개 · 눌러서 지난 기록을 볼 수 있어요", archived.length) : tr("보관함이 비었어요. 습관 카드의 ⋯ 메뉴에서 '보관함으로 옮기기'를 고르면 여기로 와요.") });
    for (const h of archived) {
      renderArchiveRow(wrap, h, {
        color: colorOf(h), today,
        onOpen: () => this.go("archdetail", h.key),
        onRestore: () => this.plugin.setArchived(h, false),
      });
    }
    if (archived.length) wrap.createDiv({ cls: "hg-ainfo2 hg-afoot", text: tr("보관해도 기록은 지워지지 않아요 · 다시 시작하면 같은 기록을 이어서 써요") });
  }
}
