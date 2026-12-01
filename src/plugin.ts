import { Plugin, TFile, TFolder, normalizePath, Notice, Menu } from "obsidian";
import type { MenuItem, TAbstractFile } from "obsidian";
import { DASHBOARD_TEMPLATE, DEFAULT_SETTINGS, PRESET_COLORS, UNIT_HOURS, WD_ORDER } from "./constants";
import { resolveLang, setLang, tr, unitLabel } from "./i18n";
import { fmDel, fmGet, fmKey, fmSet, fmSetUnit, normalizeUnit, resolveKeyStyle, unitForKey } from "./frontmatter";
import { addDays, fmt, monthKey } from "./dates";
import { habitStart } from "./stats";
import { writeQty } from "./format";
import { convertAmount, itemsLine, knownItems, mergeItems, parseDates, parseEntries, parseItemLines, splitItem, parseLog, parseSkips, parseTitle } from "./parse";
import { dedupeLog, planImport, rewriteDay, safeFileName, upsertDays } from "./importLog";
import { MAC_SYNC_FILES } from "./macSyncFiles";
import { buildUnits, unitNames } from "./routines";
import type { Unit } from "./routines";
import { HabitView } from "./view";
import { ConfirmModal, DateModal, NumberModal, PeriodModal } from "./modals/simple";
import { GoalsModal } from "./modals/goals";
import { RecordModal } from "./modals/record";
import { ItemsModal } from "./modals/items";
import { NewHabitModal } from "./modals/newHabit";
import type { NewHabitResult } from "./modals/newHabit";
import { HabitGridSettingTab } from "./settingTab";
import type { DateStr, Dict, WriteTarget, Frontmatter, Habit, HabitBase, HabitTarget, ItemMap, MonthDays, MonthMap, Prefs, RoutineInfo } from "./types";

export class HabitGridPlugin extends Plugin {
  prefs!: Prefs;
  importing: Promise<void> | null = null;
  /** 마지막으로 읽은 루틴 목록 (⋯ 메뉴가 바로 쓴다) */
  routines: RoutineInfo[] = [];

  async onload() {
    const saved = ((await this.loadData()) as Record<string, unknown> | null) || {};
    // 지금 쓰는 설정만 읽는다 (예전 버전에서 남은 키는 버린다)
    const known = [...Object.keys(DEFAULT_SETTINGS), "habitOrder", "modes", "logCursor", "goalsFolded", "routineFolded"];
    this.prefs = { ...DEFAULT_SETTINGS, ...(Object.fromEntries(Object.entries(saved).filter(([k]) => known.includes(k))) as Partial<Prefs>) };
    setLang(resolveLang(this.prefs.lang));
    this.registerMarkdownCodeBlockProcessor("habit", (source, el, ctx) => {
      ctx.addChild(new HabitView(this, el, source));
    });
    this.addSettingTab(new HabitGridSettingTab(this.app, this));

    this.addRibbonIcon("layout-grid", tr("습관 대시보드 열기"), () => this.openDashboard());
    this.addCommand({ id: "open-dashboard", name: tr("습관 대시보드 열기"), callback: () => this.openDashboard() });
    this.addCommand({ id: "setup", name: tr("습관 폴더와 대시보드 만들기"), callback: () => this.setup(true) });
    this.addCommand({ id: "new-habit", name: tr("새 습관 만들기"), callback: () => { void this.newHabit(); } });
    this.addCommand({
      id: "insert-today-view", name: tr("일간·주간 기록 코드 넣기"),
      editorCallback: (editor) => editor.replaceSelection("```habit\nview: today\n```\n"),
    });
    this.addCommand({ id: "record", name: tr("습관 기록하기 (날짜 골라서)"), callback: () => this.openRecorder() });
    this.addRibbonIcon("calendar-check", tr("습관 기록하기"), () => this.openRecorder());

    this.app.workspace.onLayoutReady(() => {
      if (!this.prefs.initialized) void this.setup(false);
    });
  }

  onunload() {
    activeDocument.querySelectorAll(".hg-pop").forEach((n) => n.remove());
  }

  get dashboardPath() {
    return normalizePath(`${this.prefs.folder}/${this.prefs.dashboardName}.md`);
  }

  isDashboard(file: TFile) {
    if (file.path === this.dashboardPath) return true;
    const fm = this.app.metadataCache.getFileCache(file)?.frontmatter;
    return !!(fm && fm["habit-dashboard"]);
  }

  // 습관 폴더와 대시보드가 없으면 만든다
  async setup(notify: boolean) {
    const { vault } = this.app;
    const folder = normalizePath(this.prefs.folder);
    try {
      if (!vault.getAbstractFileByPath(folder)) await vault.createFolder(folder);
      if (!vault.getAbstractFileByPath(this.dashboardPath)) await vault.create(this.dashboardPath, DASHBOARD_TEMPLATE);
      // 단축어가 기록을 덧붙일 폴더와 빈 기록 파일 (이미 있으면 그대로 둔다)
      const syncPath = normalizePath(`${folder}/${this.prefs.syncDir || "sync"}`);
      if (!vault.getAbstractFileByPath(syncPath)) await vault.createFolder(syncPath);
      const hasLog = (() => {
        const dir = vault.getAbstractFileByPath(syncPath);
        return dir instanceof TFolder && dir.children.some((c) => c instanceof TFile && c.extension === "md" && this.isLog(c));
      })();
      if (!hasLog) await vault.create(normalizePath(`${syncPath}/${this.prefs.logName}.md`), "");
      this.prefs.initialized = true;
      await this.saveSettings();
      if (notify) new Notice(tr("'{0}' 폴더와 대시보드를 준비했어요", folder));
    } catch (e) {
      console.error("habit-grid setup", e);
      if (notify) new Notice(tr("습관 폴더를 만들지 못했어요"));
    }
  }

  async openDashboard() {
    let file = this.app.vault.getAbstractFileByPath(this.dashboardPath);
    if (!(file instanceof TFile)) { await this.setup(false); file = this.app.vault.getAbstractFileByPath(this.dashboardPath); }
    if (file instanceof TFile) await this.app.workspace.getLeaf(false).openFile(file);
  }

  isLog(file: TFile) {
    const name = file.basename.normalize("NFC");
    return name === this.prefs.logName.normalize("NFC");
  }

  // Property names to write in habit files: "ko" or "en"
  keyStyle() { return resolveKeyStyle(this.prefs.keyStyle); }

  // Habit 폴더의 습관들을 읽어 온다.
  //  - 습관 파일(공부.md 등): 플러그인만 고친다 (색·목표·직접 기록·제외한 날)
  //  - 미리 알림 기록.md: 단축어만 쓴다. 플러그인은 읽기만 한다
  async loadHabits(folderPath: string, only?: string[] | null): Promise<Habit[] | null> {
    await this.importLog();
    const { app } = this;
    const folder = app.vault.getAbstractFileByPath(folderPath);
    if (!(folder instanceof TFolder)) return null;
    const nfc = (x: string) => x.normalize("NFC");
    // list/ 와 archive/ 의 습관 파일, sync/ 의 미리 알림 기록을 읽는다 (폴더 이름은 설정값)
    const sub = (name: string) => folder.children.find((c) => c instanceof TFolder && nfc(c.name) === nfc(name));
    const mdIn = mdFiles;
    const subs = (...names: string[]) => names.map(sub).filter(Boolean);
    const hDirs = subs(this.prefs.habitsDir || "list", this.prefs.archiveDir || "archive"), sDirs = subs(this.prefs.syncDir || "sync");
    const logFiles = mdIn(sDirs).filter((f) => this.isLog(f));
    const logFile = logFiles[0];
    const files = mdIn(hDirs).filter((f) => !this.isDashboard(f) && !this.isLog(f));

    const groups = new Map<string, HabitTarget>();
    const group = (name: string): HabitTarget => {
      let g = groups.get(name);
      if (!g) { g = { name, main: null, log: new Map() }; groups.set(name, g); }
      return g;
    };
    for (const f of files) group(nfc(f.basename)).main = f;
    // 항목 기록이 켜진 습관(items 속성)의 이름으로 시작하는 미리 알림 제목은 그 습관의 항목이 된다
    const filePrefixes = files.filter((f) => fmGet(app.metadataCache.getFileCache(f)?.frontmatter, "items")).map((f) => nfc(f.basename));
    const prefixes = [...new Set(filePrefixes)];
    if (logFile) {
      const splitPrefix = (title: string) => {
        for (const p of prefixes) {
          if (title === p) return { prefix: p, rest: "" };
          if (title.startsWith(p) && /[\s·]/.test(title[p.length])) return { prefix: p, rest: title.slice(p.length).replace(/^[\s·]+/, "") };
        }
        return null;
      };
      const seenLog = new Set();
      // 이미 습관 파일로 옮긴 줄은 건너뛰고, 아직 못 옮긴 줄만 읽는다
      const cursors = this.prefs.logCursor || {};
      const pending = [];
      for (const f of logFiles) {
        const all = parseLog(await app.vault.cachedRead(f));
        const done = cursors[f.path] || 0;
        pending.push(...all.slice(done > all.length ? 0 : done));
      }
      for (const { ds, title } of pending) {
        const lk = ds + "\u0001" + title;
        if (seenLog.has(lk)) continue;
        seenLog.add(lk);
        const gp = splitPrefix(title);
        if (gp) {
          const g = group(gp.prefix);
          if (!g.log.has(ds)) g.log.set(ds, { amount: 0, unit: undefined });
          // "Workout 1h"처럼 이름 뒤에 양만 오면 항목이 아니라서, 그 날을 한 날로만 센다
          const amountOnly = gp.rest && (parseTitle(`${gp.prefix} ${gp.rest}`) || {}).base === gp.prefix;
          if (gp.rest && !amountOnly) {
            g.items = g.items || new Map();
            g.items.set(ds, [...(g.items.get(ds) || []), gp.rest]);
          }
          continue;
        }
        const t = parseTitle(title);
        const g = group(t ? t.base : title);
        const prev = g.log.get(ds);
        const amount = t ? t.amount : 0;
        g.log.set(ds, { amount: Math.max(prev ? prev.amount : 0, amount), unit: t ? t.unit : (prev && prev.unit) });
      }
    }

    let list: HabitTarget[] = [...groups.values()];
    if (only) list = only.map((h) => groups.get(nfc(h))).filter((g): g is HabitTarget => !!g);
    const order = (this.prefs.habitOrder || []).map(nfc);
    const rank = (n: string) => { const i = order.indexOf(nfc(n)); return i < 0 ? 1e6 : i; };
    list.sort((a, b) => rank(a.name) - rank(b.name) || a.name.localeCompare(b.name, "ko"));

    const out: Habit[] = [];
    for (const g of list) {
      const mainText = g.main ? await app.vault.cachedRead(g.main) : "";
      const fm: Frontmatter = (g.main && app.metadataCache.getFileCache(g.main)?.frontmatter) || {};
      const unitRaw = normalizeUnit(fmGet(fm, "unit"));
      const skips = parseSkips(mainText);
      const rawStart = fmGet(fm, "start") ? String(fmGet(fm, "start")).slice(0, 10) : "";
      const ps = /^\d{4}-\d{2}-\d{2}$/.test(rawStart) ? rawStart : "";
      const logDates = new Set(g.log.keys());
      const logUnit = [...g.log.values()].map((v) => v.unit).find(Boolean);
      const freqsRaw = numMap(fmGet(fm, "weeklyTimes"));
      const daysRaw: MonthDays = {};
      for (const [k, v] of Object.entries(asRecord(fmGet(fm, "weekdays")))) { const a = (Array.isArray(v) ? v : []).map(Number).filter((n) => n >= 0 && n <= 6); if (a.length) daysRaw[String(k)] = [...new Set(a)]; }
      const freqs: MonthMap = { ...freqsRaw };
      for (const [k, v] of Object.entries(daysRaw)) freqs[k] = v.length;
      const isItems = prefixes.includes(nfc(g.name));
      const logItems: ItemMap = new Map(g.items || []);
      const fileItems: ItemMap = isItems ? parseItemLines(mainText) : new Map<string, string[]>();
      for (const ds of skips) { logItems.delete(ds); fileItems.delete(ds); }
      const items = mergeItems(logItems, fileItems);
      const base: Omit<HabitBase, "set"> = {
        name: g.name, key: `${folderPath}/${g.name}`, fm, color: asString(fmGet(fm, "color")), freqs, freqsRaw, days: daysRaw,
        target: g, file: g.main ?? null, logDates, items: isItems || items.size ? items : null, itemsLog: logItems, itemsFile: fileItems, isItems,
        archived: !!fmGet(fm, "archived"), startDate: ps,
        hiddenItems: asArray(fmGet(fm, "hiddenItems")).map(String),
        routine: nfc(asString(fmGet(fm, "routine"))),
      };

      if (!unitRaw && !logUnit) {
        const set = new Set([...parseDates(mainText), ...logDates]);
        for (const ds of skips) set.delete(ds);
        const pd = parseInt(asString(fmGet(fm, "duration")) || "0", 10) || 0;
        out.push({ ...base, kind: "check", set,
          period: pd > 0 && ps ? { days: pd, start: ps } : null });
        continue;
      }

      const unit: string = (typeof unitRaw === "string" ? unitRaw : "") || logUnit || UNIT_HOURS;
      const entries = new Map<DateStr, number>();
      const inferred: MonthMap = {};
      const addAuto = (ds: string, amount: number) => {
        entries.set(ds, Math.max(entries.get(ds) || 0, amount));
        if (amount) { const mk = ds.slice(0, 7); inferred[mk] = Math.max(inferred[mk] || 0, amount); }
      };
      for (const [ds, v] of g.log) addAuto(ds, convertAmount(v.amount, v.unit, unit));
      for (const [ds, v] of parseEntries(mainText)) if (v > 0) entries.set(ds, v); // 직접 적은 값이 우선
      for (const ds of skips) entries.delete(ds);
      for (const [ds, v] of [...entries]) if (!v) entries.delete(ds);
      const explicit = numMap(fmGet(fm, "monthGoals"));
      // 시간·양 습관은 항목 습관과 겹치지 않는다
      out.push({ ...base, isItems: false, items: null, itemsLog: null, itemsFile: null, kind: "measure", unit, entries, set: new Set(entries.keys()),
        explicit, inferred, monthGoals: { ...inferred, ...explicit } });
    }
    return out;
  }

  // 루틴(묶음) 파일: <습관 폴더>/<routineDir>/이름.md. 파일 이름이 루틴 이름이고, 색 같은 설정은 속성에 둔다.
  // 루틴에 들어간 습관은 자기 파일에 `루틴: 이름` 속성을 갖는다
  loadRoutines(folderPath: string): RoutineInfo[] {
    const folder = this.app.vault.getAbstractFileByPath(folderPath);
    if (!(folder instanceof TFolder)) { this.routines = []; return []; }
    const nfc = (x: string) => x.normalize("NFC");
    const dirName = this.prefs.routineDir || "routine";
    const dir = folder.children.find((c) => c instanceof TFolder && nfc(c.name) === nfc(dirName));
    const list = mdFiles(dir).map((f): RoutineInfo => {
      const fm = this.app.metadataCache.getFileCache(f)?.frontmatter;
      return { name: nfc(f.basename), key: `${folderPath}/${dirName}/${nfc(f.basename)}`, file: f, color: asString(fmGet(fm, "color")) };
    }).sort((a, b) => a.name.localeCompare(b.name, "ko"));
    this.routines = list;
    return list;
  }

  routinePath(name: string) { return normalizePath(`${this.prefs.folder}/${this.prefs.routineDir || "routine"}/${name}.md`); }
  async ensureRoutineDir() {
    const { vault } = this.app;
    for (const p of [normalizePath(this.prefs.folder), normalizePath(`${this.prefs.folder}/${this.prefs.routineDir || "routine"}`)]) {
      if (!vault.getAbstractFileByPath(p)) await vault.createFolder(p);
    }
  }

  // 루틴 파일을 만든다. 이미 있으면 그대로 두고 그 이름을 돌려준다. 이름을 못 쓰면 빈 문자열
  async createRoutineFile(name: string) {
    const safe = safeFileName(name);
    if (!safe) return "";
    const path = this.routinePath(safe);
    if (!(this.app.vault.getAbstractFileByPath(path) instanceof TFile)) {
      await this.ensureRoutineDir();
      await this.app.vault.create(path, "");
    }
    return safe;
  }

  // 습관을 루틴에 넣거나(이름) 뺀다(빈 문자열)
  async setRoutine(h: Habit, name: string, silent = false) {
    const file = await this.mainFileOf(h.target, h.kind === "measure" ? h.unit : null);
    await this.app.fileManager.processFrontMatter(file, (fm: Frontmatter) => {
      if (name) fmSet(fm, "routine", name, this.keyStyle()); else fmDel(fm, "routine");
    });
    if (!silent) new Notice(name ? tr("'{0}'을 '{1}' 루틴에 넣었어요", h.name, name) : tr("'{0}'을 루틴에서 뺐어요", h.name));
    this.app.workspace.trigger("habit-grid:refresh");
  }

  // 루틴을 푼다: 묶인 습관은 그대로 남고 루틴 카드만 사라진다. 기록은 지워지지 않는다
  ungroupRoutine(r: RoutineInfo) {
    new ConfirmModal(this.app, {
      title: tr("'{0}' 루틴을 풀까요?", r.name),
      desc: [tr("묶여 있던 습관은 그대로 남아서 따로따로 보여요. 기록은 지워지지 않아요.")],
      okText: tr("루틴 풀기"),
      onOk: async () => {
        const nfc = (x: string) => x.normalize("NFC");
        const all = (await this.loadHabits(normalizePath(this.prefs.folder))) || [];
        for (const h of all) if (nfc(h.routine || "") === nfc(r.name)) await this.setRoutine(h, "", true);
        await this.app.vault.trash(r.file, true);
        new Notice(tr("'{0}' 루틴을 풀었어요", r.name));
        this.app.workspace.trigger("habit-grid:refresh");
      },
    }).open();
  }

  openRoutineMenu(evt: MouseEvent, r: RoutineInfo) {
    const menu = new Menu();
    menu.addItem((i: MenuItem) => i.setTitle(tr("색 바꾸기")).setIcon("palette").onClick(() => this.openColorMenu(evt, r.file, "", r.color)));
    menu.addItem((i: MenuItem) => i.setTitle(tr("이 루틴에 새 습관 추가")).setIcon("plus").onClick(() => { void this.newHabit(r.name); }));
    menu.addSeparator();
    menu.addItem((i: MenuItem) => i.setTitle(tr("위로 옮기기")).setIcon("arrow-up").onClick(() => this.moveRoutine(r, -1)));
    menu.addItem((i: MenuItem) => i.setTitle(tr("아래로 옮기기")).setIcon("arrow-down").onClick(() => this.moveRoutine(r, 1)));
    menu.addSeparator();
    menu.addItem((i: MenuItem) => i.setTitle(tr("루틴 풀기")).setIcon("ungroup").onClick(() => this.ungroupRoutine(r)));
    menu.showAtMouseEvent(evt);
  }

  // 로그에서 같은 날짜·제목의 중복 줄을 지운다. 먼저 새 줄을 모두 습관 파일로 옮기고, 지운 줄 수를 돌려준다.
  // 단축어가 다음에 다시 덧붙이므로, 그 사이에 새로 들어온 줄이 잘못 지워져도 복구된다
  async tidyLog() {
    const { vault } = this.app;
    await this.importLog();
    const folder = vault.getAbstractFileByPath(normalizePath(this.prefs.folder));
    if (!(folder instanceof TFolder)) return 0;
    const nfc = (x: string) => x.normalize("NFC");
    const dir = folder.children.find((c) => c instanceof TFolder && nfc(c.name) === nfc(this.prefs.syncDir || "sync"));
    const logs = mdFiles(dir).filter((f) => this.isLog(f));
    const cursors = Object.assign({}, this.prefs.logCursor);
    let total = 0;
    for (const lf of logs) {
      let removed = 0, cursor = cursors[lf.path] || 0;
      await vault.process(lf, (text) => {
        const r = dedupeLog(text, cursor);
        removed = r.removed; cursor = r.cursor;
        return r.removed ? r.text : text;
      });
      if (removed) { cursors[lf.path] = cursor; total += removed; }
    }
    if (total) { this.prefs.logCursor = cursors; await this.saveSettings(); }
    return total;
  }

  // Mac 동기화 설치에 필요한 파일을 볼트 안(<습관 폴더>/mac-sync/)에 만들고, 터미널에 붙여 넣을 명령을 돌려준다.
  // 파일을 만들기만 하고 실행은 사용자가 한다
  async createMacSyncFiles() {
    const { vault } = this.app;
    const dir = normalizePath(`${this.prefs.folder}/mac-sync`);
    if (!vault.getAbstractFileByPath(normalizePath(this.prefs.folder))) await vault.createFolder(normalizePath(this.prefs.folder));
    if (!vault.getAbstractFileByPath(dir)) await vault.createFolder(dir);
    for (const [name, text] of Object.entries(MAC_SYNC_FILES)) {
      const path = normalizePath(`${dir}/${name}`);
      const body = text.replaceAll("@CONFIG_DIR@", vault.configDir);
      const existing = vault.getAbstractFileByPath(path);
      if (existing instanceof TFile) await vault.modify(existing, body); else await vault.create(path, body);
    }
    const ad = vault.adapter as { getBasePath?: () => string };
    const base = typeof ad.getBasePath === "function" ? ad.getBasePath() : "/path/to/your/vault";
    return `bash "${base}/${dir}/install-mac-sync.sh" "${base}"`;
  }

  // 로그(받은편지함)에 새로 덧붙은 줄을 습관 파일로 옮긴다. 없는 습관은 파일을 만든다
  importLog() {
    if (!this.importing) {
      this.importing = this.doImport().catch((e) => console.error("habit-grid import", e)).finally(() => { this.importing = null; });
    }
    return this.importing;
  }

  async doImport() {
    const { vault, fileManager, metadataCache } = this.app;
    if (typeof vault.create !== "function" || !fileManager) return;
    const folder = vault.getAbstractFileByPath(normalizePath(this.prefs.folder));
    if (!(folder instanceof TFolder)) return;
    const nfc = (x: string) => x.normalize("NFC");
    const sub = (name: string) => folder.children.find((c) => c instanceof TFolder && nfc(c.name) === nfc(name));
    const mdIn = mdFiles;
    const logFiles = mdIn(sub(this.prefs.syncDir || "sync")).filter((f) => this.isLog(f));
    if (!logFiles.length) return;
    const cursors = Object.assign({}, this.prefs.logCursor);
    const todo = [];
    for (const lf of logFiles) {
      const entries = parseLog(await vault.read(lf));
      const done = cursors[lf.path] || 0;
      todo.push({ lf, entries, fresh: entries.slice(done > entries.length ? 0 : done) });
    }
    if (todo.every((t) => !t.fresh.length && cursors[t.lf.path] === t.entries.length)) return;

    const files = new Map<string, TFile>();
    for (const f of [...mdIn(sub(this.prefs.habitsDir || "list")), ...mdIn(sub(this.prefs.archiveDir || "archive"))]) {
      if (!this.isDashboard(f) && !this.isLog(f)) files.set(nfc(f.basename), f);
    }
    const prefixes = [...files].filter(([, f]) => fmGet(metadataCache.getFileCache(f)?.frontmatter, "items")).map(([n]) => n);
    const plan = planImport(todo.flatMap((t) => t.fresh), prefixes);
    const reserved = [nfc(this.prefs.logName), nfc(this.prefs.dashboardName)];
    for (const h of plan.values()) {
      const safe = safeFileName(h.name);
      if (!safe || reserved.includes(nfc(safe))) continue;
      let file = files.get(nfc(safe));
      if (!file) {
        await this.ensureHabitDir();
        const path = this.habitFilePath(safe);
        const existing = vault.getAbstractFileByPath(path);
        file = existing instanceof TFile ? existing : await vault.create(path, "");
        files.set(nfc(safe), file);
      }
      const fm = metadataCache.getFileCache(file)?.frontmatter;
      const unitRaw = normalizeUnit(fmGet(fm, "unit"));
      let unit: string | undefined = typeof unitRaw === "string" ? unitRaw : undefined;
      const isItems = prefixes.includes(nfc(safe));
      if (h.unit && !unit && !isItems) {
        const hu = h.unit;
        unit = hu;
        await fileManager.processFrontMatter(file, (f: Frontmatter) => fmSetUnit(f, hu, this.keyStyle()));
      }
      await vault.process(file, (text) => upsertDays(text, h.days, { unit: isItems ? undefined : unit, isItems, amountUnit: h.unit }));
    }
    for (const t of todo) cursors[t.lf.path] = t.entries.length;
    this.prefs.logCursor = cursors;
    await this.saveSettings();
  }

  // 습관 파일에서 그 날짜 줄을 바꾼다. 미리 알림으로 들어온 날을 지우면 '- [ ] 날짜'로 제외 표시
  async writeDay(h: WriteTarget, ds: string, line: string | null) {
    const file = await this.mainFileOf(h.target, h.kind === "measure" ? (h.unit ?? null) : null);
    await this.app.vault.process(file, (text) => {
      return rewriteDay(text, ds, line);
    });
  }

  async recordCheck(h: Habit, ds: string, on: boolean) {
    if (h.period && ds < h.period.start) { new Notice(tr("기간 시작 전 날짜는 기록할 수 없어요")); return; }
    await this.writeDay(h, ds, on ? `- [x] ${ds}` : null);
    const [, m, d] = ds.split("-").map(Number);
    new Notice(tr("{0} · {1}월 {2}일 {3}", h.name, m, d, on ? tr("기록했어요") : tr("기록을 지웠어요")));
  }

  async recordValue(h: WriteTarget, ds: string, v: number) {
    await this.writeDay(h, ds, v > 0 ? `- [x] ${ds} ${writeQty(v, h.unit ?? UNIT_HOURS)}` : null);
  }

  // group(target)으로 기록에 필요한 정보를 만든다
  habitOf(target: HabitTarget | TFile, unit: string) {
    if (!(target instanceof TFile)) {
      return { name: target.name, target, kind: "measure" as const, unit, logDates: new Set<DateStr>(target.log.keys()) };
    }
    return { name: target.basename, target, kind: "measure" as const, unit, logDates: new Set<DateStr>() };
  }

  openHabitMenu(evt: MouseEvent, h: Habit) {
    const menu = new Menu();
    menu.addItem((i: MenuItem) => i.setTitle(tr("색 바꾸기")).setIcon("palette").onClick(() => this.openColorMenu(evt, h.target, h.kind === "measure" ? h.unit : "", h.color)));
    if (h.kind === "check") {
      menu.addSeparator();
      this.addPeriodItems(menu, h);
      menu.addSeparator();
    }
    if (h.kind === "check") menu.addItem((i: MenuItem) => i.setTitle(h.isItems ? tr("항목 기록 끄기") : tr("항목 기록 켜기")).setIcon("list-checks").onClick(() => this.toggleItems(h)));
    menu.addItem((i: MenuItem) => i.setTitle(tr("위로 옮기기")).setIcon("arrow-up").onClick(() => this.moveHabit(h, -1)));
    menu.addItem((i: MenuItem) => i.setTitle(tr("아래로 옮기기")).setIcon("arrow-down").onClick(() => this.moveHabit(h, 1)));
    menu.addSeparator();
    menu.addItem((i: MenuItem) => i.setTitle(tr("시작일 바꾸기")).setIcon("calendar").onClick(() => this.askStart(h)));
    menu.addItem((i: MenuItem) => i.setTitle(tr("지난 기록 채우기")).setIcon("calendar-check").onClick(() => this.openRecorder()));
    this.addRoutineItems(menu, h);
    menu.addSeparator();
    menu.addItem((i: MenuItem) => i.setTitle(tr("보관함으로 옮기기")).setIcon("archive").onClick(() => this.setArchived(h, true)));
    menu.showAtMouseEvent(evt);
  }

  // ⋯ 메뉴의 루틴 항목: 루틴으로 옮기기(루틴 고르기), 루틴에서 빼기
  addRoutineItems(menu: Menu, h: Habit) {
    const cur = (h.routine || "").normalize("NFC");
    const others = this.routines.filter((r) => r.name !== cur);
    const inRoutine = !!cur && this.routines.some((r) => r.name === cur);
    if (!others.length && !inRoutine) return;
    menu.addSeparator();
    if (others.length) {
      let flatFrom = -1;
      menu.addItem((i: MenuItem) => {
        i.setIcon("layers");
        const withSub = i as MenuItem & { setSubmenu?: () => Menu };
        if (typeof withSub.setSubmenu === "function") {
          i.setTitle(tr("루틴으로 옮기기"));
          const sub = withSub.setSubmenu();
          for (const r of others) sub.addItem((s: MenuItem) => s.setTitle(r.name).onClick(() => { void this.setRoutine(h, r.name); }));
        } else {
          // 하위 메뉴를 못 쓰는 옵시디언에서는 루틴마다 항목을 따로 둔다
          i.setTitle(tr("루틴으로 옮기기 · {0}", others[0].name)).onClick(() => { void this.setRoutine(h, others[0].name); });
          flatFrom = 1;
        }
      });
      if (flatFrom > 0) for (const r of others.slice(flatFrom)) menu.addItem((i: MenuItem) => i.setTitle(tr("루틴으로 옮기기 · {0}", r.name)).setIcon("layers").onClick(() => { void this.setRoutine(h, r.name); }));
    }
    if (inRoutine) menu.addItem((i: MenuItem) => i.setTitle(tr("루틴에서 빼기")).setIcon("log-out").onClick(() => { void this.setRoutine(h, ""); }));
  }

  // 기간 관련 메뉴 항목 (카드 ⋯ 메뉴와 기간 칩 메뉴가 같이 쓴다)
  addPeriodItems(menu: Menu, h: Habit) {
    if (h.period) {
      menu.addItem((i: MenuItem) => i.setTitle(tr("주 몇 회 정하기")).setIcon("calendar-days").onClick(() => this.openGoals(h, new Date().getFullYear())));
      menu.addItem((i: MenuItem) => i.setTitle(tr("기간 +30일")).setIcon("calendar-plus").onClick(() => this.extendPeriod(h, 30)));
      menu.addItem((i: MenuItem) => i.setTitle(tr("기간 +66일")).setIcon("calendar-plus").onClick(() => this.extendPeriod(h, 66)));
      menu.addItem((i: MenuItem) => i.setTitle(tr("기간 직접 입력")).setIcon("pencil").onClick(() => this.askPeriod(h)));
      menu.addItem((i: MenuItem) => i.setTitle(tr("기간 없음으로 바꾸기")).setIcon("infinity").onClick(() => this.extendPeriod(h, 0)));
    } else {
      menu.addItem((i: MenuItem) => i.setTitle(tr("기간 정하기")).setIcon("calendar-range").onClick(() => this.askPeriod(h)));
    }
  }

  // 기간 칩을 눌렀을 때 뜨는 메뉴
  openPeriodMenu(evt: MouseEvent, h: Habit) {
    const menu = new Menu();
    this.addPeriodItems(menu, h);
    menu.addSeparator();
    menu.addItem((i: MenuItem) => i.setTitle(tr("시작일 바꾸기")).setIcon("calendar").onClick(() => this.askStart(h)));
    menu.showAtMouseEvent(evt);
  }

  // n>0: 기간을 n일 늘림(없으면 오늘부터 n일), n===0: 기간 없음, n<0: 총 기간을 -n일로 지정
  async extendPeriod(h: Habit, n: number, confirmed?: boolean) {
    if (n === 0 && h.period && !confirmed) {
      new ConfirmModal(this.app, {
        title: tr("기간 없음으로 바꿀까요?"),
        desc: [tr("'{0}'의 {1}일 챌린지 설정(기간·시작일)이 지워져요.", h.name, h.period.days), tr("기록은 그대로 남지만, 나중에 기간을 다시 정하면 원래 시작일이 아니라 그날부터 새로 세요. 지금 챌린지로는 돌아올 수 없어요.")],
        okText: tr("기간 없음으로 바꾸기"),
        onOk: () => this.extendPeriod(h, 0, true),
      }).open();
      return;
    }
    const file = await this.mainFileOf(h.target, null);
    await this.app.fileManager.processFrontMatter(file, (fm: Frontmatter) => {
      const style = this.keyStyle();
      if (n === 0) { fmDel(fm, "duration"); fmDel(fm, "start"); return; }
      if (n < 0) { fmSet(fm, "duration", -n, style); if (!fmGet(fm, "start")) fmSet(fm, "start", fmt(new Date()), style); return; }
      const cur = parseInt(asString(fmGet(fm, "duration")) || "0", 10) || 0;
      if (cur > 0 && fmGet(fm, "start")) fmSet(fm, "duration", cur + n, style);
      else { fmSet(fm, "duration", n, style); fmSet(fm, "start", fmt(new Date()), style); }
    });
    new Notice(n === 0 ? tr("'{0}'은 기간 없이 계속해요", h.name) : tr("'{0}' 기간을 늘렸어요", h.name));
  }
  // 메인 화면 순서를 저장한다 (루틴에 묶인 습관은 루틴 안에서 이어서 저장)
  async saveUnitOrder(units: Unit[]) {
    const nfc = (x: string) => x.normalize("NFC");
    const names = units.flatMap(unitNames).map(nfc);
    const rest = (this.prefs.habitOrder || []).filter((n) => !names.includes(nfc(n)));
    this.prefs.habitOrder = [...names, ...rest];
    await this.saveSettings();
    this.app.workspace.trigger("habit-grid:refresh");
  }
  async loadUnits() {
    const folderPath = normalizePath(this.prefs.folder);
    const all = ((await this.loadHabits(folderPath)) || []).filter((x) => !x.archived);
    return buildUnits(all, this.loadRoutines(folderPath));
  }
  // 습관 하나를 위/아래로: 루틴 안의 습관은 같은 루틴 안에서, 혼자 있는 습관은 다른 카드(루틴 포함) 사이에서 움직인다
  async moveHabit(h: Habit, delta: number) {
    const nfc = (x: string) => x.normalize("NFC");
    const units = await this.loadUnits();
    const idx = units.findIndex((u) => (u.kind === "habit" ? nfc(u.h.name) === nfc(h.name) : u.kids.some((k) => nfc(k.name) === nfc(h.name))));
    if (idx < 0) return;
    const u = units[idx];
    let moved = false;
    if (u.kind === "routine") {
      const i = u.kids.findIndex((k) => nfc(k.name) === nfc(h.name)), j = i + delta;
      if (j >= 0 && j < u.kids.length) { [u.kids[i], u.kids[j]] = [u.kids[j], u.kids[i]]; moved = true; }
    } else {
      let j = idx + delta;
      while (j >= 0 && j < units.length && unitNames(units[j]).length === 0) j += delta;
      if (j >= 0 && j < units.length) { [units[idx], units[j]] = [units[j], units[idx]]; moved = true; }
    }
    if (!moved) { new Notice(delta < 0 ? tr("이미 맨 위예요") : tr("이미 맨 아래예요")); return; }
    await this.saveUnitOrder(units);
  }
  async moveRoutine(r: RoutineInfo, delta: number) {
    const units = await this.loadUnits();
    const idx = units.findIndex((u) => u.kind === "routine" && u.routine.name === r.name);
    if (idx < 0 || !unitNames(units[idx]).length) { new Notice(tr("습관을 넣은 뒤에 순서를 바꿀 수 있어요")); return; }
    let j = idx + delta;
    while (j >= 0 && j < units.length && unitNames(units[j]).length === 0) j += delta;
    if (j < 0 || j >= units.length) { new Notice(delta < 0 ? tr("이미 맨 위예요") : tr("이미 맨 아래예요")); return; }
    [units[idx], units[j]] = [units[j], units[idx]];
    await this.saveUnitOrder(units);
  }
  // 습관의 항목 기록을 켜거나 끈다. 켜면 같은 이름으로 시작하는 미리 알림도 항목으로 모인다
  async toggleItems(h: Habit) {
    const file = await this.mainFileOf(h.target, null);
    const turnOn = !h.isItems;
    await this.app.fileManager.processFrontMatter(file, (fm: Frontmatter) => {
      if (turnOn) fmSet(fm, "items", true, this.keyStyle()); else fmDel(fm, "items");
    });
    new Notice(turnOn ? tr("'{0}'에 항목 기록을 켰어요", h.name) : tr("'{0}'의 항목 기록을 껐어요", h.name));
  }

  // 항목이 있는 습관: 그 날 한 항목을 고른다. 하나도 안 골라도 그 날은 기록돼요
  openItems(h: Habit, ds: string) {
    // 추천은 최근 두 달 안에 쓴 항목만, 사용자가 뺀 항목은 제외
    const { names, last } = knownItems(h.items, fmt(addDays(new Date(), -60)));
    const hidden = new Set(h.hiddenItems || []);
    const [, m, d] = ds.split("-").map(Number);
    new ItemsModal(this.app, {
      title: tr("{0} · {1}월 {2}일", h.name, m, d),
      known: names.filter((n) => !hidden.has(n)),
      lastAmount: last,
      locked: (h.itemsLog && h.itemsLog.get(ds)) || [],
      selected: ((h.itemsFile && h.itemsFile.get(ds)) || []).map(splitItem),
      hasRecord: h.set.has(ds),
      onSubmit: (items: string[]) => this.recordItems(h, ds, items),
      onClear: () => this.recordCheck(h, ds, false),
      onHide: (name: string, done: () => void) => this.hideItem(h, name, done),
    }).open();
  }

  // 추천 목록에서 항목을 뺀다. 지난 기록은 그대로 두고, 실수로 지우지 않게 한 번 더 묻는다
  hideItem(h: Habit, name: string, done: () => void) {
    new ConfirmModal(this.app, {
      title: tr("'{0}' 항목을 추천 목록에서 뺄까요?", name),
      desc: [tr("지난 기록은 그대로 남아요. 다시 기록하면 목록에 돌아와요.")],
      okText: tr("목록에서 빼기"),
      onOk: async () => {
        const file = await this.mainFileOf(h.target, null);
        await this.app.fileManager.processFrontMatter(file, (fm: Frontmatter) => {
          const list = asArray(fmGet(fm, "hiddenItems")).map(String);
          if (!list.includes(name)) list.push(name);
          fmSet(fm, "hiddenItems", list, this.keyStyle());
        });
        done();
      },
    }).open();
  }

  async recordItems(h: Habit, ds: string, items: string[]) {
    await this.writeDay(h, ds, itemsLine(ds, items));
    // 다시 기록한 항목은 추천 목록에 돌아온다
    const used = new Set(items.map((x) => splitItem(x).name));
    if ((h.hiddenItems || []).some((n) => used.has(n))) {
      const file = await this.mainFileOf(h.target, null);
      await this.app.fileManager.processFrontMatter(file, (fm: Frontmatter) => {
        const rest = asArray(fmGet(fm, "hiddenItems")).map(String).filter((n) => !used.has(n));
        if (rest.length) fmSet(fm, "hiddenItems", rest, this.keyStyle()); else fmDel(fm, "hiddenItems");
      });
    }
    const [, m, d] = ds.split("-").map(Number);
    new Notice(tr("{0}월 {1}일 기록을 저장했어요", m, d));
  }

  askStart(h: Habit) {
    new DateModal(this.app, {
      title: tr("시작일"), desc: tr("이 날부터 기록해요"),
      value: habitStart(h) || fmt(new Date()),
      onSubmit: async (ds: string) => {
        const file = await this.mainFileOf(h.target, h.kind === "measure" ? h.unit : null);
        await this.app.fileManager.processFrontMatter(file, (fm: Frontmatter) => { fmSet(fm, "start", ds, this.keyStyle()); });
        new Notice(tr("'{0}' 시작일을 바꿨어요", h.name));
      },
    }).open();
  }
  askPeriod(h: Habit) {
    // 기간(총 며칠)과 시작일을 한 창에서 정한다. 기본 시작일은 이 습관의 시작일, 없으면 오늘
    new PeriodModal(this.app, {
      title: tr("기간 정하기"),
      days: h.period ? h.period.days : 66,
      start: (h.period && h.period.start) || habitStart(h) || fmt(new Date()),
      onSubmit: (days: number, ds: string) => this.startPeriod(h, days, ds),
    }).open();
  }
  async startPeriod(h: Habit, days: number, ds: string) {
    const file = await this.mainFileOf(h.target, null);
    await this.app.fileManager.processFrontMatter(file, (fm: Frontmatter) => {
      fmSet(fm, "duration", days, this.keyStyle());
      fmSet(fm, "start", ds, this.keyStyle());
    });
    new Notice(tr("'{0}'의 {1}일 챌린지를 설정했어요", h.name, days));
  }
  async setArchived(h: Habit, on: boolean) {
    const file = await this.mainFileOf(h.target, h.kind === "measure" ? h.unit : null);
    await this.app.fileManager.processFrontMatter(file, (fm: Frontmatter) => {
      if (on) fmSet(fm, "archived", true, this.keyStyle()); else fmDel(fm, "archived");
    });
    await this.moveHabitFile(file, on);
    new Notice(on ? tr("'{0}'을 보관함으로 옮겼어요. 기록은 그대로 남아 있어요", h.name) : tr("'{0}'을 다시 꺼냈어요", h.name));
  }

  // 보관하면 archive 폴더로, 다시 꺼내면 list 폴더로 파일을 옮긴다
  async moveHabitFile(file: TFile, toArchive: boolean) {
    try {
      const { vault, fileManager } = this.app;
      const dirName = toArchive ? (this.prefs.archiveDir || "archive") : (this.prefs.habitsDir || "list");
      const dir = normalizePath(`${this.prefs.folder}/${dirName}`);
      if (file.parent && file.parent.path === dir) return;
      if (!vault.getAbstractFileByPath(dir)) await vault.createFolder(dir);
      const dest = normalizePath(`${dir}/${file.name}`);
      if (vault.getAbstractFileByPath(dest)) return;
      await fileManager.renameFile(file, dest);
    } catch (e) { console.error("habit-grid archive move", e); }
  }
  openRecorder(date?: Date) {
    new RecordModal(this.app, this, date || new Date()).open();
  }

  habitFilePath(name: string) {
    return normalizePath(`${this.prefs.folder}/${this.prefs.habitsDir || "list"}/${name}.md`);
  }
  async ensureHabitDir() {
    const { vault } = this.app;
    for (const p of [normalizePath(this.prefs.folder), normalizePath(`${this.prefs.folder}/${this.prefs.habitsDir || "list"}`)]) {
      if (!vault.getAbstractFileByPath(p)) await vault.createFolder(p);
    }
  }

  // 묶음(group)이면 본 파일을 찾고, 없으면 만든다
  async mainFileOf(target: HabitTarget | TFile, unit?: string | null): Promise<TFile> {
    if (target instanceof TFile) return target;
    if (target.main) return target.main;
    const path = this.habitFilePath(target.name);
    const existing = this.app.vault.getAbstractFileByPath(path);
    if (existing instanceof TFile) return existing;
    await this.ensureHabitDir();
    const unitKey = fmKey("unit", this.keyStyle());
    const created = await this.app.vault.create(path, unit ? `---\n${unitKey}: ${unitForKey(unit, unitKey)}\n---\n` : "");
    target.main = created;
    return created;
  }

  askValue(target: HabitTarget | TFile, ds: string, cur: number, unit: string, fallback: number) {
    const u = unit;
    const name = target instanceof TFile ? target.basename : target.name;
    const [, m, d] = ds.split("-").map(Number);
    new NumberModal(this.app, {
      title: tr("{0} · {1}월 {2}일", name, m, d), desc: u === UNIT_HOURS ? tr("이날 한 시간을 적어 주세요.") : tr("이날 한 양을 적어 주세요."),
      value: cur || fallback || 0, unit: u, allowClear: cur > 0,
      onSubmit: async (v: number) => this.recordValue(this.habitOf(target, u), ds, v),
    }).open();
  }

  // 색 고르기: 맥의 기본(네이티브) 메뉴에는 동그라미를 못 넣어서 직접 그린 작은 창을 쓴다
  openColorMenu(evt: MouseEvent | null | undefined, target: HabitTarget | TFile, unit: string, current: string) {
    const apply = async (color: string) => {
      const file = await this.mainFileOf(target, unit || null);
      await this.app.fileManager.processFrontMatter(file, (fm: Frontmatter) => {
        if (color) fmSet(fm, "color", color, this.keyStyle()); else fmDel(fm, "color");
      });
    };
    const cur = (current || "").toLowerCase();
    activeDocument.querySelectorAll(".hg-pop").forEach((n) => n.remove());
    const pop = activeDocument.body.createDiv({ cls: "hg-pop" });
    const close = () => {
      pop.remove();
      activeDocument.removeEventListener("mousedown", onDoc, true);
      activeDocument.removeEventListener("keydown", onKey, true);
    };
    const onDoc = (e: MouseEvent) => { if (!pop.contains(e.target as Node)) close(); };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") close(); };
    const row = (label: string, bg: string, active: boolean, fn: () => void) => {
      const r = pop.createDiv({ cls: "hg-pop-row" + (active ? " is-on" : "") });
      const sw = r.createSpan({ cls: "hg-pop-sw" });
      sw.style.background = bg;
      r.createSpan({ cls: "hg-pop-name", text: label });
      if (active) r.createSpan({ cls: "hg-pop-check", text: "✓" });
      r.addEventListener("click", () => { close(); fn(); });
      return r;
    };
    row(tr("기본 색"), "var(--interactive-accent)", !cur, () => { void apply(""); });
    pop.createDiv({ cls: "hg-pop-sep" });
    for (const [name, hex] of PRESET_COLORS) row(tr(name), hex, cur === hex.toLowerCase(), () => { void apply(hex); });
    pop.createDiv({ cls: "hg-pop-sep" });
    row(tr("직접 고르기…"), "conic-gradient(#cf5f66, #c98a2b, #4f9d5d, #3f7fd1, #7567d9, #cf5f66)", false, () => {
      const input = activeDocument.body.createEl("input", { type: "color", cls: "hg-hidden-color" });
      input.addEventListener("change", () => { void apply(input.value); input.remove(); });
      input.addEventListener("blur", () => window.setTimeout(() => input.remove(), 500));
      input.click();
    });
    // 누른 자리 근처에, 화면 밖으로 안 나가게
    const x = (evt && evt.clientX) || 80, y = (evt && evt.clientY) || 80;
    const w = pop.offsetWidth || 190, h = pop.offsetHeight || 340;
    pop.style.left = `${Math.max(8, Math.min(x, activeWindow.innerWidth - w - 8))}px`;
    pop.style.top = `${Math.max(8, Math.min(y + 8, activeWindow.innerHeight - h - 8))}px`;
    window.setTimeout(() => {
      activeDocument.addEventListener("mousedown", onDoc, true);
      activeDocument.addEventListener("keydown", onKey, true);
    }, 0);
  }

  openGoals(h: Habit, year: number) {
    new GoalsModal(this.app, {
      name: h.name, unit: h.kind === "measure" ? h.unit : "", year, measure: h.kind === "measure", color: h.color || this.prefs.color || "",
      explicit: h.kind === "measure" ? h.explicit : {}, inferred: h.kind === "measure" ? h.inferred : {}, freqs: h.freqsRaw, days: h.days,
      onSave: async (work: MonthMap, fwork: MonthMap, dwork: MonthDays) => {
        const file = await this.mainFileOf(h.target, h.kind === "measure" ? h.unit : null);
        await this.app.fileManager.processFrontMatter(file, (fm: Frontmatter) => {
          const style = this.keyStyle();
          const sortObj = <T,>(o: Dict<T>): Dict<T> => { const r: Dict<T> = {}; for (const k of Object.keys(o).sort()) r[k] = o[k]; return r; };
          if (h.kind === "measure") {
            if (Object.keys(work).length) fmSet(fm, "monthGoals", sortObj(work), style); else fmDel(fm, "monthGoals");
            if (!fmGet(fm, "unit")) fmSetUnit(fm, h.unit, style);
          }
          for (const k of Object.keys(dwork)) if (!dwork[k].length) delete dwork[k];
          if (Object.keys(dwork).length) fmSet(fm, "weekdays", sortObj(dwork), style); else fmDel(fm, "weekdays");
          if (Object.keys(fwork).length) fmSet(fm, "weeklyTimes", sortObj(fwork), style); else fmDel(fm, "weeklyTimes");
        });
        new Notice(tr("{0} 목표를 저장했어요", h.name));
      },
    }).open();
  }

  askMonthGoal(target: HabitTarget | TFile, key: string, cur: number, unit: string) {
    const u = unit;
    const name = target instanceof TFile ? target.basename : target.name;
    const [y, m] = key.split("-").map(Number);
    new NumberModal(this.app, {
      title: tr("{0} · {1}년 {2}월 목표", name, y, m), desc: tr("하루에 몇 {0} 하면 달성으로 볼까요? 비워 두면 앞 달 목표를 이어서 써요.", unitLabel(u)),
      value: cur, unit: u, allowClear: true,
      onSubmit: async (v: number) => this.app.fileManager.processFrontMatter(await this.mainFileOf(target, u), (fm: Frontmatter) => {
        const goals: MonthMap = numMap(fmGet(fm, "monthGoals"));
        if (v > 0) goals[key] = Math.round(v * 10000) / 10000; else delete goals[key];
        const sorted: MonthMap = {};
        for (const k of Object.keys(goals).sort()) sorted[k] = goals[k];
        fmSet(fm, "monthGoals", sorted, this.keyStyle());
      }),
    }).open();
  }

  async newHabit(routine?: string) {
    const folderPath = normalizePath(this.prefs.folder);
    const nfc = (x: string) => x.normalize("NFC");
    const routines = this.loadRoutines(folderPath).map((r) => r.name);
    const habits = ((await this.loadHabits(folderPath)) || []).filter((h) => !h.archived).map((h) => ({ name: h.name, routine: routines.includes(nfc(h.routine || "")) ? nfc(h.routine) : "" }));
    new NewHabitModal(this.app, async (res: NewHabitResult) => {
      const { name, kind, unit, goal, freq, days, period, start } = res;
      // 루틴(묶음): 루틴 파일을 만들고 고른 습관을 넣는다
      if (kind === "routine") {
        const safe = safeFileName(name);
        if (!safe) { new Notice(tr("이름을 적어 주세요")); return; }
        if (this.app.vault.getAbstractFileByPath(this.routinePath(safe))) { new Notice(tr("같은 이름의 루틴이 이미 있어요")); return; }
        await this.createRoutineFile(safe);
        if (res.members.length) {
          const all = (await this.loadHabits(folderPath)) || [];
          for (const m of res.members) { const h = all.find((x) => nfc(x.name) === nfc(m)); if (h) await this.setRoutine(h, safe, true); }
        }
        new Notice(tr("'{0}' 루틴을 만들었어요", safe));
        this.app.workspace.trigger("habit-grid:refresh");
        return;
      }
      const path = this.habitFilePath(name);
      if (this.app.vault.getAbstractFileByPath(path)) { new Notice(tr("같은 이름의 습관이 이미 있어요")); return; }
      await this.ensureHabitDir();
      const routineName = res.routine ? (res.newRoutine ? await this.createRoutineFile(res.routine) : res.routine) : "";
      const key = monthKey(new Date());
      const style = this.keyStyle();
      const fm: string[] = [];
      if (kind === "measure") {
        fm.push(`${fmKey("unit", style)}: ${unitForKey(unit, fmKey("unit", style))}`);
        if (goal > 0) fm.push(`${fmKey("monthGoals", style)}:`, `  "${key}": ${Math.round(goal * 10000) / 10000}`);
      }
      if (days && days.length) fm.push(`${fmKey("weekdays", style)}:`, `  "${key}": [${WD_ORDER.filter((d) => days.includes(d)).join(", ")}]`);
      else if (freq > 0) fm.push(`${fmKey("weeklyTimes", style)}:`, `  "${key}": ${freq}`);
      if (period > 0) fm.push(`${fmKey("duration", style)}: ${period}`);
      fm.push(`${fmKey("start", style)}: ${start || fmt(new Date())}`);
      // 항목 기록: 미리 알림 제목이 '이름 + 내용'이면 내용이 이 습관의 항목으로 모인다
      if (kind === "items") fm.push(`${fmKey("items", style)}: true`);
      if (routineName) fm.push(`${fmKey("routine", style)}: ${JSON.stringify(routineName)}`);
      await this.app.vault.create(path, fm.length ? `---\n${fm.join("\n")}\n---\n` : "");
      new Notice(kind === "measure" ? tr("'{0}' 습관을 만들었어요. 대시보드에서 칸을 눌러 기록하세요", name) : tr("'{0}' 습관을 만들었어요", name));
      this.app.workspace.trigger("habit-grid:refresh");
    }, { routines, habits, routine: routine ? nfc(routine) : "" }).open();
  }

  async saveSettings() { await this.saveData(this.prefs); }
}

function mdFiles(fd: TAbstractFile | null | undefined | (TAbstractFile | null | undefined)[]): TFile[] {
  const dirs = Array.isArray(fd) ? fd : [fd];
  return dirs.flatMap((d) => (d instanceof TFolder ? d.children.filter((f): f is TFile => f instanceof TFile && f.extension === "md") : []));
}

function asRecord(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}
function asArray(v: unknown): unknown[] { return Array.isArray(v) ? v : v == null || v === "" ? [] : [v]; }
function numMap(v: unknown): MonthMap {
  const out: MonthMap = {};
  for (const [k, x] of Object.entries(asRecord(v))) { const n = Number(x); if (!Number.isNaN(n)) out[k] = n; }
  return out;
}
function asString(v: unknown): string { return typeof v === "string" || typeof v === "number" || typeof v === "boolean" ? String(v) : ""; }
