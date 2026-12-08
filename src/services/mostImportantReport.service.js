// GET /reports/most-important — the "انتہائی اہم کاموں کی رپورٹ": every task an admin marked
// "انتہائی اہم کام" (Task.isMostImportant) among the dashboard's current filters, as a PDF or JPEG
// in the same page shell, fonts, logo and header as the existing task report (report.service.js,
// whose helpers are reused, never changed).
//
// Read-only: nothing here writes anything. Every value shown comes from what is stored or from an
// existing rule:
// - the tasks: task.service.js listTasks (same RBAC scoping as GET /tasks), unpaginated;
// - تکمیل فیصد: the stored completionPercent, with the app's own "—" rule (hasNoRecordedCompletion);
// - باقی دن / تاخیر: an OPEN task's (ongoing/pending) timeStatus computed now with the existing
//   computeTimeStatus — the stored one is only refreshed by the daily 07:00 run — and a FINISHED
//   task's (complete/closed) stored timeStatus: that is the value the existing function gave when
//   it was completed or closed, the one its rating was based on. Nothing is saved.
const TaskUpdate = require('../models/TaskUpdate');
const User = require('../models/User');
const taskService = require('./task.service');
const reportService = require('./report.service');
const { formatDateUrduKarachi } = require('../utils/formatDate');

const UNPAGINATED_LIMIT = 100000;

const REPORT_TITLE = 'انتہائی اہم کاموں کی رپورٹ';
const COLUMN_LABELS = ['کوڈ نمبر', 'کام کی تفصیل', 'آخری اپڈیٹ', 'تکمیل فیصد', 'باقی دن / تاخیر'];
const GIVEN_LABEL = 'دیا گیا';
const TASK_COUNT_LABEL = 'کاموں کی تعداد';
const FILTERS_LABEL = 'فلٹر';
const EMPTY_REPORT_TEXT = 'ان فلٹرز کے مطابق کوئی انتہائی اہم کام نہیں ملا۔';
// A long update is shortened to this many characters, with "…".
const UPDATE_TEXT_MAX_CHARS = 300;

// The app's own Urdu labels for each filter value (frontend: utils/taskDisplay.js STATUS_META and
// PERFORMANCE_META, utils/taskFilters.js UNRATED_LABEL, utils/taskReceipt.js, FilterBar.jsx).
const STATUS_LABELS = { ongoing: 'جاری', pending: 'پینڈنگ', complete: 'مکمل', closed: 'کلوز' };
const RATING_LABELS = { excellent: 'ممتاز', good: 'بہتر', fair: 'مناسب', weak: 'کمزور', '-': 'بغیر درجہ بندی' };
const RATING_SOURCE_LABELS = { synthetic: 'تخمینی', real: 'اصل' };
const RECEIPT_LABELS = { received: 'وصول شدہ', not_received: 'وصول نہیں ہوا', partial: 'جزوی' };

const { escapeHtml, bdi } = reportService;

// باقی دن / تاخیر — the app's existing on-screen wording (frontend/src/utils/formatDate.js
// formatTimeStatusLabel), plus "(کام جاری)" on a still-open overdue task, in this report only.
function formatDaysLabel(timeStatus) {
  if (!timeStatus) return '-';
  const { type, days } = timeStatus;
  switch (type) {
    case 'remaining':
      return days === 0 ? 'آج آخری تاریخ ہے' : `${days} دن باقی`;
    case 'overdue':
      return `${days} دن تاخیر سے (کام جاری)`;
    case 'early':
      return days === 0 ? 'وقت پر مکمل ہوا' : `${days} دن پہلے مکمل ہوا`;
    case 'late':
      return `${days} دن تاخیر سے مکمل ہوا`;
    default:
      return '-';
  }
}

// See the header comment: open → computed now; finished → as stored.
function timeStatusForReport(task, now) {
  if (task.status === 'ongoing' || task.status === 'pending') {
    return taskService.computeTimeStatus(task, now);
  }
  return task.timeStatus;
}

// The same rule as frontend/src/utils/taskDisplay.js hasNoRecordedCompletion (kept in step with it):
// a closed task the historical import brought in with no recorded completion shows "—", not "0%".
function hasNoRecordedCompletion(task) {
  return task.status === 'closed' && !(task.completionPercent > 0) && task.syntheticRating != null;
}

function formatPercentLabel(task) {
  return hasNoRecordedCompletion(task) ? '—' : `${task.completionPercent ?? 0}%`;
}

function shortenText(text, maxChars = UPDATE_TEXT_MAX_CHARS) {
  const chars = Array.from(String(text || '').trim());
  if (chars.length <= maxChars) return chars.join('');
  return `${chars.slice(0, maxChars).join('').trimEnd()}…`;
}

function idOf(value) {
  if (!value) return null;
  return String(value._id ?? value.id ?? value);
}

// آخری اپڈیٹ — the newest update written by one of the task's CURRENT assignees who is not an
// admin. An admin's update (a reply, a final reply) or one by someone no longer on the task never
// counts. `updatesNewestFirst` is that task's updates, newest first.
function latestAssigneeUpdate(task, updatesNewestFirst) {
  const assigneeIds = new Set(task.assignees.map(idOf));
  return (
    updatesNewestFirst.find(
      (update) => update.updatedBy && assigneeIds.has(idOf(update.updatedBy)) && update.updatedBy.role !== 'admin'
    ) || null
  );
}

function buildRow(task, updatesNewestFirst, now) {
  const update = latestAssigneeUpdate(task, updatesNewestFirst);
  const timeStatus = timeStatusForReport(task, now);
  return {
    codeNumber: task.codeNumber,
    title: task.title,
    givenDate: formatDateUrduKarachi(task.createdAt),
    latestUpdate: update ? { text: shortenText(update.description), date: formatDateUrduKarachi(update.createdAt) } : null,
    percentLabel: formatPercentLabel(task),
    timeStatus,
    daysLabel: formatDaysLabel(timeStatus),
  };
}

function formatDateRangeUrdu(from, to) {
  if (from && to) return `${formatDateUrduKarachi(from)} تا ${formatDateUrduKarachi(to)}`;
  if (from) return `${formatDateUrduKarachi(from)} سے`;
  return `${formatDateUrduKarachi(to)} تک`;
}

// Every filter that was applied, in Urdu — the Zimmedar (assigneeId) is shown on its own line.
function buildFilterParts(filters = {}) {
  const parts = [];
  if (filters.status) parts.push(`کیفیت: ${STATUS_LABELS[filters.status] || filters.status}`);
  if (filters.performanceRating) parts.push(`کارکردگی: ${RATING_LABELS[filters.performanceRating] || filters.performanceRating}`);
  if (filters.ratingSource) parts.push(`درجہ بندی: ${RATING_SOURCE_LABELS[filters.ratingSource] || filters.ratingSource}`);
  if (filters.responsibility) parts.push(`ذمہ داری: ${filters.responsibility}`);
  if (filters.deadlineFrom || filters.deadlineTo) parts.push(`آخری تاریخ: ${formatDateRangeUrdu(filters.deadlineFrom, filters.deadlineTo)}`);
  if (filters.entryFrom || filters.entryTo) parts.push(`تاریخِ اندراج: ${formatDateRangeUrdu(filters.entryFrom, filters.entryTo)}`);
  if (filters.search) parts.push(`تلاش: "${filters.search}"`);
  if (filters.receipt) parts.push(`وصولی: ${RECEIPT_LABELS[filters.receipt] || filters.receipt}`);
  return parts;
}

// Deadline first, then code number — a stable order inside every group.
function byDeadlineThenCode(a, b) {
  const diff = new Date(a.deadline).getTime() - new Date(b.deadline).getTime();
  if (diff !== 0) return diff;
  return String(a.codeNumber).localeCompare(String(b.codeNumber));
}

async function buildMostImportantReportData(requestingUser, filters = {}, { now = new Date() } = {}) {
  const { items } = await taskService.listTasks(
    requestingUser,
    { ...filters, isMostImportant: true },
    { page: 1, limit: UNPAGINATED_LIMIT, sortBy: 'deadline', sortOrder: 'asc' }
  );
  const tasks = [...items].sort(byDeadlineThenCode);

  const updatesByTaskId = {};
  if (tasks.length > 0) {
    const updates = await TaskUpdate.find({ taskId: { $in: tasks.map((t) => t._id) } })
      .sort({ createdAt: -1, _id: -1 })
      .populate('updatedBy', 'name role')
      .lean();
    updates.forEach((update) => {
      (updatesByTaskId[String(update.taskId)] ||= []).push(update);
    });
  }

  // groupTasksByAssignee (report.service.js) groups { task, updates } items: one section per
  // Zimmedar, a task with several assignees under each of them — or, with a Zimmedar filter, only
  // under that one. Here `updates` carries the task's finished report row.
  const reportItems = tasks.map((task) => ({ task, updates: buildRow(task, updatesByTaskId[String(task._id)] || [], now) }));
  const groups = reportService
    .groupTasksByAssignee(reportItems, { onlyAssigneeId: filters.assigneeId })
    .map((group) => ({ assignee: group.assignee, rows: group.tasks.map(({ updates: row }) => row) }));

  let zimmedar = null;
  if (filters.assigneeId) {
    const fromGroup = groups.find((g) => String(g.assignee.id) === String(filters.assigneeId));
    if (fromGroup) {
      zimmedar = { name: fromGroup.assignee.name, responsibility: fromGroup.assignee.responsibility };
    } else {
      const user = await User.findById(filters.assigneeId).select('name responsibility').lean().catch(() => null);
      if (user) zimmedar = { name: user.name, responsibility: user.responsibility };
    }
  }

  return {
    title: REPORT_TITLE,
    generatedByLine: `${requestingUser.name} (${requestingUser.responsibility})`,
    generatedAtLabel: formatDateUrduKarachi(now),
    zimmedar,
    filterParts: buildFilterParts(filters),
    taskCount: tasks.length,
    grouped: !filters.assigneeId,
    groups,
  };
}

// ---- HTML ------------------------------------------------------------------------------------

// Only this report's own table; the page shell, fonts and the branded header styles come from
// report.service.js's htmlDocument (scoped under .task-report there), unchanged.
const REPORT_STYLE = `
<style>
  .mi-report p.mi-zimmedar { text-align: center; font-size: 16px; color: #1F6F3F; margin: 2px 0; }
  .mi-report p.filter-description { text-align: center; margin: 2px 0; }
  .mi-report p.mi-count { text-align: center; font-size: 13px; margin: 2px 0 12px; }
  .mi-report table.mi-table { margin-top: 8px; }
  .mi-report table.mi-table thead { display: table-header-group; }
  .mi-report table.mi-table tr { break-inside: avoid; page-break-inside: avoid; }
  .mi-report table.mi-table th:nth-child(1), .mi-report table.mi-table td:nth-child(1) { width: 11%; white-space: nowrap; }
  .mi-report table.mi-table th:nth-child(2), .mi-report table.mi-table td:nth-child(2) { width: 31%; }
  .mi-report table.mi-table th:nth-child(3), .mi-report table.mi-table td:nth-child(3) { width: 31%; }
  .mi-report table.mi-table th:nth-child(4), .mi-report table.mi-table td:nth-child(4) { width: 10%; text-align: center; white-space: nowrap; }
  .mi-report table.mi-table th:nth-child(5), .mi-report table.mi-table td:nth-child(5) { width: 17%; }
  .mi-report .mi-sub { font-size: 11px; color: #555; margin-top: 2px; }
  .mi-report .mi-none { color: #888; }
  .mi-report .mi-behind { color: #B91C1C; }
  .mi-report p.mi-empty { text-align: center; color: #777; margin: 24px 0; }
</style>`;

function renderRowHtml(row) {
  const updateCell = row.latestUpdate
    ? `${escapeHtml(row.latestUpdate.text)}<div class="mi-sub">${escapeHtml(row.latestUpdate.date)}</div>`
    : `<span class="mi-none">${escapeHtml(reportService.EMPTY_UPDATES_TEXT)}</span>`;
  const behind = row.timeStatus && (row.timeStatus.type === 'overdue' || row.timeStatus.type === 'late');
  return `<tr>
<td>${bdi(escapeHtml(row.codeNumber))}</td>
<td>${escapeHtml(row.title)}<div class="mi-sub">${escapeHtml(GIVEN_LABEL)}: ${escapeHtml(row.givenDate)}</div></td>
<td>${updateCell}</td>
<td>${bdi(escapeHtml(row.percentLabel))}</td>
<td${behind ? ' class="mi-behind"' : ''}>${escapeHtml(row.daysLabel)}</td>
</tr>`;
}

function renderTableHtml(rows) {
  return `<table class="mi-table">
<thead><tr>${COLUMN_LABELS.map((label) => `<th>${escapeHtml(label)}</th>`).join('')}</tr></thead>
<tbody>${rows.map(renderRowHtml).join('')}</tbody>
</table>`;
}

function renderMostImportantReportHtml(data) {
  let groupsHtml;
  if (data.groups.length === 0) {
    groupsHtml = `<p class="mi-empty">${escapeHtml(EMPTY_REPORT_TEXT)}</p>`;
  } else if (data.grouped) {
    groupsHtml = data.groups
      .map(
        (group) => `
<h2 class="assignee-header">${escapeHtml(reportService.ASSIGNEE_LABEL)}: ${escapeHtml(group.assignee.name)} — ${escapeHtml(reportService.RESPONSIBILITY_LABEL)}: ${escapeHtml(group.assignee.responsibility)} (${group.rows.length})</h2>
${renderTableHtml(group.rows)}`
      )
      .join('');
  } else {
    groupsHtml = renderTableHtml(data.groups.flatMap((group) => group.rows));
  }

  const zimmedarHtml = data.zimmedar
    ? `<p class="mi-zimmedar">${escapeHtml(reportService.ASSIGNEE_LABEL)}: ${escapeHtml(data.zimmedar.name)} — ${escapeHtml(reportService.RESPONSIBILITY_LABEL)}: ${escapeHtml(data.zimmedar.responsibility)}</p>`
    : '';
  const filtersHtml =
    data.filterParts.length > 0 ? `<p class="filter-description">${escapeHtml(FILTERS_LABEL)}: ${escapeHtml(data.filterParts.join('، '))}</p>` : '';

  const body = `${REPORT_STYLE}
<div class="task-report mi-report">
<div class="brand-header">
<img class="brand-logo" src="data:image/png;base64,${reportService.LOGO_BASE64}" alt="Dawat-e-Islami" />
<div class="brand-title">${escapeHtml(reportService.BRAND_TITLE)}</div>
<p class="brand-meta">${escapeHtml(reportService.GENERATED_BY_LABEL)}: ${bdi(escapeHtml(data.generatedByLine))}</p>
<p class="brand-meta">${escapeHtml(reportService.GENERATED_AT_LABEL)}: ${escapeHtml(data.generatedAtLabel)}</p>
</div>
<hr class="brand-divider" />
<h1 class="report-title">${escapeHtml(data.title)}</h1>
${zimmedarHtml}
${filtersHtml}
<p class="mi-count">${escapeHtml(TASK_COUNT_LABEL)}: ${data.taskCount}</p>
${groupsHtml}
</div>`;

  return reportService.htmlDocument(data.title, body);
}

async function generateMostImportantReport(requestingUser, filters, { format, now } = {}) {
  const data = await buildMostImportantReportData(requestingUser, filters, { now });
  const html = renderMostImportantReportHtml(data);
  const buffer = format === 'pdf' ? await reportService.generatePdf(html) : await reportService.generateJpeg(html);
  return { buffer, taskCount: data.taskCount };
}

module.exports = {
  buildMostImportantReportData,
  renderMostImportantReportHtml,
  generateMostImportantReport,
  formatDaysLabel,
  timeStatusForReport,
  latestAssigneeUpdate,
  shortenText,
  hasNoRecordedCompletion,
  COLUMN_LABELS,
  REPORT_TITLE,
  EMPTY_REPORT_TEXT,
};
