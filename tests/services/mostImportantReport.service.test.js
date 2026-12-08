const mongoose = require('mongoose');
const { connect, closeDatabase, clearDatabase } = require('../helpers/db');
const User = require('../../src/models/User');
const Task = require('../../src/models/Task');
const TaskUpdate = require('../../src/models/TaskUpdate');
const taskService = require('../../src/services/task.service');
const {
  buildMostImportantReportData,
  renderMostImportantReportHtml,
  formatDaysLabel,
  shortenText,
  COLUMN_LABELS,
  EMPTY_REPORT_TEXT,
} = require('../../src/services/mostImportantReport.service');

// The most-important report's content (mostImportantReport.service.js): which tasks, the five
// columns, grouping and the header — and that it reuses the existing rules unchanged.
beforeAll(async () => connect());
afterEach(async () => clearDatabase());
afterAll(async () => closeDatabase());

// 12:00 in Karachi on 8 December 2026.
const NOW = new Date('2026-12-08T07:00:00.000Z');
const day = (iso) => new Date(`${iso}T00:00:00.000Z`); // how a date-input deadline is stored

let counter = 0;
let admin;
async function makeUser(name, role = 'user') {
  counter += 1;
  return User.create({ name, email: `s${counter}-${new mongoose.Types.ObjectId()}@x.com`, responsibility: `ذمہ داری ${name}`, role });
}
const adminRequester = () => ({ id: admin.id, role: 'admin', name: admin.name, responsibility: admin.responsibility });

// Inserted raw so createdAt / timeStatus are exactly what the test says.
async function insertTask(assignees, extra = {}) {
  counter += 1;
  const doc = {
    codeNumber: `2614${String(counter).padStart(3, '0')}`,
    title: `کام ${counter}`,
    assignees: assignees.map((u) => u._id),
    responsibility: 'R',
    deadline: day('2026-12-20'),
    status: 'ongoing',
    completionPercent: 30,
    lastUpdateAt: null,
    timeStatus: { type: 'remaining', days: 12 },
    performanceRating: '-',
    createdBy: admin._id,
    closedBy: null,
    closedAt: null,
    createdAt: day('2026-12-01'),
    updatedAt: day('2026-12-01'),
    isMostImportant: true,
    ...extra,
  };
  // `undefined` means "no such field", as on an old task.
  Object.keys(doc).forEach((key) => doc[key] === undefined && delete doc[key]);
  const { insertedId } = await Task.collection.insertOne(doc);
  return Task.findById(insertedId);
}
async function insertUpdate(task, by, description, createdAt) {
  const { insertedId } = await TaskUpdate.collection.insertOne({ taskId: task._id, updatedBy: by._id, description, completionPercent: 50, attachment: null, createdAt });
  return insertedId;
}
const build = (filters = {}, now = NOW) => buildMostImportantReportData(adminRequester(), filters, { now });
const rowsOf = (data) => data.groups.flatMap((g) => g.rows);
const rowFor = (data, task) => rowsOf(data).find((r) => r.codeNumber === task.codeNumber);

beforeEach(async () => {
  admin = await makeUser('منتظم', 'admin');
});

describe('which tasks', () => {
  it('only tasks marked most important, among the filters given', async () => {
    const a = await makeUser('الف');
    const marked = await insertTask([a]);
    await insertTask([a], { isMostImportant: false });
    await insertTask([a], { isMostImportant: undefined });
    await insertTask([a], { status: 'closed', closedAt: day('2026-12-02') }); // marked, filtered out below

    const data = await build({ status: 'ongoing' });
    expect(rowsOf(data).map((r) => r.codeNumber)).toEqual([marked.codeNumber]);
    expect(data.taskCount).toBe(1);
  });

  it('all of them, not a page: 120 tasks all appear', async () => {
    const a = await makeUser('الف');
    await Promise.all(Array.from({ length: 120 }, () => insertTask([a])));
    const data = await build();
    expect(data.taskCount).toBe(120);
    expect(rowsOf(data)).toHaveLength(120);
  });

  it('no match: no groups, a count of 0 and the empty message in the page', async () => {
    const data = await build();
    expect(data.groups).toEqual([]);
    expect(data.taskCount).toBe(0);
    expect(renderMostImportantReportHtml(data)).toContain(EMPTY_REPORT_TEXT);
  });
});

describe('grouping and order', () => {
  it('no Zimmedar filter: one section per Zimmedar, a two-person task under both, deadline order inside', async () => {
    const a = await makeUser('الف');
    const b = await makeUser('ب');
    const late = await insertTask([a], { deadline: day('2026-12-25') });
    const early = await insertTask([a], { deadline: day('2026-12-10') });
    const shared = await insertTask([a, b], { deadline: day('2026-12-15') });

    const data = await build();

    expect(data.grouped).toBe(true);
    expect(data.zimmedar).toBeNull();
    expect(data.taskCount).toBe(3);
    const byName = Object.fromEntries(data.groups.map((g) => [g.assignee.name, g.rows.map((r) => r.codeNumber)]));
    expect(byName).toEqual({ الف: [early.codeNumber, shared.codeNumber, late.codeNumber], ب: [shared.codeNumber] });
  });

  it('a Zimmedar filter: one table, the name in the header, a co-assignee gets no section', async () => {
    const a = await makeUser('الف');
    const b = await makeUser('ب');
    await insertTask([a, b]);
    await insertTask([b]);

    const data = await build({ assigneeId: a.id });

    expect(data.grouped).toBe(false);
    expect(data.zimmedar).toEqual({ name: 'الف', responsibility: 'ذمہ داری الف' });
    expect(data.groups).toHaveLength(1);
    const html = renderMostImportantReportHtml(data);
    expect(html).toContain('ذمہ دار: الف');
    expect(html).not.toContain('class="assignee-header"');
  });

  it('a Zimmedar with no marked task: still named in the header, with the empty message', async () => {
    const a = await makeUser('الف');
    const data = await build({ assigneeId: a.id });
    expect(data.zimmedar).toEqual({ name: 'الف', responsibility: 'ذمہ داری الف' });
    expect(renderMostImportantReportHtml(data)).toContain(EMPTY_REPORT_TEXT);
  });
});

describe('the five columns', () => {
  it('exactly five column headings, right to left in this order', async () => {
    const a = await makeUser('الف');
    await insertTask([a]);
    const html = renderMostImportantReportHtml(await build());
    expect(COLUMN_LABELS).toEqual(['کوڈ نمبر', 'کام کی تفصیل', 'آخری اپڈیٹ', 'تکمیل فیصد', 'باقی دن / تاخیر']);
    const headRow = html.match(/<thead><tr>(.*?)<\/tr><\/thead>/)[1];
    expect(headRow.match(/<th>/g)).toHaveLength(5);
    COLUMN_LABELS.forEach((label) => expect(headRow).toContain(label));
    const bodyRow = html.match(/<tbody><tr>([\s\S]*?)<\/tr>/)[1];
    expect(bodyRow.match(/<td[ >]/g)).toHaveLength(5);
  });

  it('کام کی تفصیل: the title with the date it was given (Karachi calendar, Urdu month)', async () => {
    const a = await makeUser('الف');
    // An imported task: createdAt is the source sheet's date at UTC midnight.
    const imported = await insertTask([a], { createdAt: day('2025-01-24') });
    // Created in the app at 22:30 Karachi time on 30 November = 17:30 UTC.
    const inApp = await insertTask([a], { createdAt: new Date('2026-11-30T17:30:00.000Z') });
    const data = await build();
    expect(rowFor(data, imported).givenDate).toBe('24 جنوری 2025');
    expect(rowFor(data, inApp).givenDate).toBe('30 نومبر 2026');
    expect(renderMostImportantReportHtml(data)).toContain('دیا گیا: 24 جنوری 2025');
  });

  it('آخری اپڈیٹ: the newest update by an assignee — never an admin\'s, never someone off the task', async () => {
    const a = await makeUser('الف');
    const outsider = await makeUser('باہر');
    const task = await insertTask([a]);
    await insertUpdate(task, a, 'ذمہ دار کی پرانی اپڈیٹ', new Date('2026-12-02T05:00:00Z'));
    await insertUpdate(task, a, 'ذمہ دار کی تازہ اپڈیٹ', new Date('2026-12-04T05:00:00Z'));
    await insertUpdate(task, admin, 'منتظم کا جواب', new Date('2026-12-06T05:00:00Z'));
    await insertUpdate(task, outsider, 'کسی اور کی بات', new Date('2026-12-07T05:00:00Z'));

    const row = rowFor(await build(), task);
    expect(row.latestUpdate).toEqual({ text: 'ذمہ دار کی تازہ اپڈیٹ', date: '4 دسمبر 2026' });
  });

  it('آخری اپڈیٹ: only an admin updated, or nobody: "کوئی اپڈیٹ نہیں"', async () => {
    const a = await makeUser('الف');
    const adminOnly = await insertTask([a]);
    await insertUpdate(adminOnly, admin, 'منتظم کا جواب', new Date('2026-12-06T05:00:00Z'));
    const none = await insertTask([a]);
    const data = await build();
    expect(rowFor(data, adminOnly).latestUpdate).toBeNull();
    expect(rowFor(data, none).latestUpdate).toBeNull();
    expect(renderMostImportantReportHtml(data).match(/کوئی اپڈیٹ نہیں/g)).toHaveLength(2);
  });

  it('آخری اپڈیٹ: a very long text is shortened to 300 characters with "…"', async () => {
    const a = await makeUser('الف');
    const task = await insertTask([a]);
    await insertUpdate(task, a, 'ب'.repeat(450), new Date('2026-12-04T05:00:00Z'));
    const { text } = rowFor(await build(), task).latestUpdate;
    expect(Array.from(text)).toHaveLength(301);
    expect(text.endsWith('…')).toBe(true);
    expect(shortenText('چھوٹی بات')).toBe('چھوٹی بات');
  });

  it('تکمیل فیصد: the stored percent; "—" for a closed imported task with no recorded completion', async () => {
    const a = await makeUser('الف');
    const normal = await insertTask([a], { completionPercent: 65 });
    const closedZeroApp = await insertTask([a], { status: 'closed', closedAt: day('2026-12-02'), completionPercent: 0, timeStatus: { type: 'early', days: 18 } });
    const closedZeroImported = await insertTask([a], {
      status: 'closed',
      closedAt: day('2026-12-02'),
      completionPercent: 0,
      timeStatus: { type: 'early', days: 18 },
      syntheticRating: { isSynthetic: true, assumedPercent: 80, assignedAt: day('2026-10-05'), assignedBy: 'system:script', reason: null, history: [] },
    });
    const data = await build();
    expect(rowFor(data, normal).percentLabel).toBe('65%');
    expect(rowFor(data, closedZeroApp).percentLabel).toBe('0%');
    expect(rowFor(data, closedZeroImported).percentLabel).toBe('—');
  });
});

describe('باقی دن / تاخیر — the existing time-status rule, never a new one', () => {
  it('open tasks: computed now with computeTimeStatus (not the possibly stale stored value)', async () => {
    const a = await makeUser('الف');
    const cases = [
      ['2026-12-13', '5 دن باقی'],
      ['2026-12-09', '1 دن باقی'],
      ['2026-12-08', 'آج آخری تاریخ ہے'],
      ['2026-12-03', '5 دن تاخیر سے (کام جاری)'],
    ];
    const tasks = await Promise.all(
      cases.map(([deadline], i) => insertTask([a], { deadline: day(deadline), status: i === 3 ? 'pending' : 'ongoing', timeStatus: { type: 'remaining', days: 99 } }))
    );
    const data = await build();
    tasks.forEach((task, i) => {
      const row = rowFor(data, task);
      expect(row.timeStatus).toEqual(taskService.computeTimeStatus(task, NOW));
      expect(row.daysLabel).toBe(cases[i][1]);
    });
  });

  it('the client example: deadline the 20th, completed on the 25th → 5 days late', async () => {
    const a = await makeUser('الف');
    const task = await insertTask([a], {
      status: 'complete',
      completionPercent: 100,
      deadline: day('2026-11-20'),
      completedAt: new Date('2026-11-25T06:00:00Z'),
      lastUpdateAt: new Date('2026-11-25T06:00:00Z'),
      timeStatus: { type: 'late', days: 5 },
    });
    expect(taskService.computeTimeStatus(task, NOW)).toEqual({ type: 'late', days: 5 });
    expect(rowFor(await build(), task).daysLabel).toBe('5 دن تاخیر سے مکمل ہوا');
  });

  it('finished tasks: the stored value — what the existing rule gave at completion or close', async () => {
    const a = await makeUser('الف');
    const early = await insertTask([a], { status: 'complete', completionPercent: 100, completedAt: day('2026-12-17'), timeStatus: { type: 'early', days: 3 } });
    const onTime = await insertTask([a], { status: 'closed', closedAt: day('2026-12-20'), timeStatus: { type: 'early', days: 0 } });
    const late = await insertTask([a], { status: 'closed', closedAt: day('2026-12-25'), timeStatus: { type: 'late', days: 5 } });
    // A close with a final reply stores the lateness judged BEFORE the reply; recomputing from the
    // reply's date would say otherwise — the report keeps what is stored.
    const finalReply = await insertTask([a], {
      status: 'closed',
      deadline: day('2026-12-05'),
      lastUpdateAt: day('2026-12-07'),
      closedAt: day('2026-12-07'),
      timeStatus: { type: 'early', days: 1 },
    });
    const data = await build();
    expect(rowFor(data, early).daysLabel).toBe('3 دن پہلے مکمل ہوا');
    expect(rowFor(data, onTime).daysLabel).toBe('وقت پر مکمل ہوا');
    expect(rowFor(data, late).daysLabel).toBe('5 دن تاخیر سے مکمل ہوا');
    expect(taskService.computeTimeStatus(finalReply, NOW)).toEqual({ type: 'late', days: 2 });
    expect(rowFor(data, finalReply).daysLabel).toBe('1 دن پہلے مکمل ہوا');
  });

  it('labels: the app\'s wording, plus "(کام جاری)" on an open overdue task', () => {
    expect(formatDaysLabel({ type: 'remaining', days: 5 })).toBe('5 دن باقی');
    expect(formatDaysLabel({ type: 'remaining', days: 0 })).toBe('آج آخری تاریخ ہے');
    expect(formatDaysLabel({ type: 'overdue', days: 5 })).toBe('5 دن تاخیر سے (کام جاری)');
    expect(formatDaysLabel({ type: 'early', days: 0 })).toBe('وقت پر مکمل ہوا');
    expect(formatDaysLabel({ type: 'early', days: 3 })).toBe('3 دن پہلے مکمل ہوا');
    expect(formatDaysLabel({ type: 'late', days: 5 })).toBe('5 دن تاخیر سے مکمل ہوا');
    expect(formatDaysLabel(null)).toBe('-');
  });

  it('nothing is saved: the stale stored value is still there afterwards', async () => {
    const a = await makeUser('الف');
    const task = await insertTask([a], { timeStatus: { type: 'remaining', days: 99 } });
    const before = await Task.collection.findOne({ _id: task._id });
    await build();
    expect(await Task.collection.findOne({ _id: task._id })).toEqual(before);
  });
});

describe('header', () => {
  it('title, who generated it, the Karachi date, the count and the other filters in Urdu', async () => {
    const a = await makeUser('الف');
    await insertTask([a], { title: 'عطیات بکس کی گنتی', receipts: [{ user: a._id, assignedAt: day('2026-12-01'), assignedBy: admin._id, acknowledgedAt: null, supersededAt: null, notificationId: null, remindersSent: [] }] });
    // 01:00 on 9 December in Karachi, still 8 December in UTC.
    const data = await build({ assigneeId: a.id, status: 'ongoing', search: 'بکس', receipt: 'not_received' }, new Date('2026-12-08T20:00:00Z'));
    expect(data.title).toBe('انتہائی اہم کاموں کی رپورٹ');
    expect(data.generatedAtLabel).toBe('9 دسمبر 2026');
    expect(data.generatedByLine).toBe('منتظم (ذمہ داری منتظم)');
    expect(data.filterParts).toEqual(['کیفیت: جاری', 'تلاش: "بکس"', 'وصولی: وصول نہیں ہوا']);
    const html = renderMostImportantReportHtml(data);
    expect(html).toContain('کاموں کی تعداد: 1');
    expect(html).toContain('فلٹر: کیفیت: جاری');
  });

  it('escapes text from the database', async () => {
    const a = await makeUser('الف');
    await insertTask([a], { title: '<script>x</script>' });
    expect(renderMostImportantReportHtml(await build())).not.toContain('<script>x</script>');
  });
});
