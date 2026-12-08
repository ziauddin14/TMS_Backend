const { z } = require('zod');
const { attachmentSchema } = require('./taskUpdate.validator');

// Existence/active-status of each id is checked in task.service.js (docs/06-backend.md §4.2
// step 1) — this schema only checks shape, so a malformed id reaches the service's uniform
// VALIDATION_ERROR-with-details path rather than being rejected here with a different shape.
const assigneeIdSchema = z.string().min(1);

// docs/05-apis.md §5 — POST /tasks body is exactly { title, assignees, responsibility, deadline }.
const createTaskSchema = z
  .object({
    title: z.string().trim().min(1, 'Title is required'),
    assignees: z.array(assigneeIdSchema).min(1, 'At least one assignee is required'),
    responsibility: z.string().trim().min(1, 'Responsibility is required'),
    deadline: z.coerce.date({ errorMap: () => ({ message: 'A valid deadline date is required' }) }),
    // "انتہائی اہم کام" — optional; a JSON boolean only. Both routes are admin-only.
    isMostImportant: z.boolean({ invalid_type_error: 'isMostImportant must be true or false' }).optional(),
  })
  .strict();

// docs/05-apis.md §5 — PATCH /tasks/:id may change title/assignees/responsibility/deadline only,
// plus the "انتہائی اہم کام" label (isMostImportant), which changes nothing else on the task.
const updateTaskSchema = z
  .object({
    title: z.string().trim().min(1).optional(),
    assignees: z.array(assigneeIdSchema).min(1).optional(),
    responsibility: z.string().trim().min(1).optional(),
    deadline: z.coerce.date().optional(),
    isMostImportant: z.boolean({ invalid_type_error: 'isMostImportant must be true or false' }).optional(),
  })
  .strict();

// The task FILTERS, on their own — the one definition shared by every endpoint that selects a set
// of tasks: GET /tasks below, GET /reports/export (report.validator.js extends listTasksQuerySchema)
// and GET /dashboard/summary (dashboard.validator.js), so the KPI cards, the table and an export
// always describe the same set for the same query string.
// ratingSource — 'synthetic': only tasks whose rating is a developer-assigned (synthetic) one;
// 'real': only tasks with a real rating (rated, and not synthetic).
// receipt — task receipt (services/receipt.service.js): 'received' / 'not_received' / 'partial'.
// What each means, for an admin and for a user, is in task.service.js's receiptFilterClauses.
const taskFilterFields = {
  status: z.enum(['ongoing', 'pending', 'complete', 'closed']).optional(),
  performanceRating: z.enum(['excellent', 'good', 'fair', 'weak', '-']).optional(),
  ratingSource: z.enum(['synthetic', 'real']).optional(),
  assigneeId: z.string().min(1).optional(),
  responsibility: z.string().trim().min(1).optional(),
  deadlineFrom: z.coerce.date().optional(),
  deadlineTo: z.coerce.date().optional(),
  entryFrom: z.coerce.date().optional(),
  entryTo: z.coerce.date().optional(),
  search: z.string().trim().min(1).optional(),
  receipt: z.enum(['received', 'not_received', 'partial']).optional(),
};

// "انتہائی اہم کام" filter — only on GET /tasks and GET /reports/most-important, deliberately NOT
// in taskFilterFields, so GET /dashboard/summary and GET /reports/export keep exactly the query
// they always accepted. Only the literal strings "true" / "false" (see report.validator.js on why
// z.coerce.boolean is a trap); absent stays undefined, which filters nothing — today's result.
const isMostImportantQueryField = z
  .enum(['true', 'false'])
  .optional()
  .transform((v) => (v === undefined ? undefined : v === 'true'));

// docs/05-apis.md §5 — GET /tasks query params.
const listTasksQuerySchema = z
  .object({
    ...taskFilterFields,
    isMostImportant: isMostImportantQueryField,
    sortBy: z
      .enum(['deadline', 'createdAt', 'codeNumber', 'title', 'completionPercent', 'status', 'performanceRating'])
      .optional()
      .default('deadline'),
    sortOrder: z.enum(['asc', 'desc']).optional().default('asc'),
    page: z.coerce.number().int().positive().optional().default(1),
    limit: z.coerce.number().int().positive().max(100).optional().default(20),
  })
  .strict();

// PATCH /tasks/:id/synthetic-rating — Admin only. A JSON number (not a numeric string), 0–100.
const editSyntheticRatingSchema = z
  .object({
    assumedPercent: z
      .number({ required_error: 'assumedPercent is required', invalid_type_error: 'assumedPercent must be a number' })
      .min(0, 'assumedPercent must be between 0 and 100')
      .max(100, 'assumedPercent must be between 0 and 100'),
    note: z.string().trim().max(500, 'note must be 500 characters or fewer').optional(),
  })
  .strict();

// DELETE /tasks/:id/synthetic-rating — Admin only. The body is optional (a DELETE often has none).
const removeSyntheticRatingSchema = z
  .object({
    note: z.string().trim().max(500, 'note must be 500 characters or fewer').optional(),
  })
  .strict()
  .optional()
  .transform((body) => body ?? {});

// PATCH /tasks/:id/close — Admin only. The body is optional: none (or {}) closes the task exactly as
// it always has. Otherwise it is the admin's final reply, saved with the close in one go
// (task.service.js closeTaskWithFinalReply): the fields of an update (POST /tasks/:id/updates),
// with the description required at 3 characters or more — the same minimum the update form asks
// for — and description + completionPercent both required once any field is sent.
const closeTaskSchema = z
  .object({
    description: z.string().trim().min(3, 'Description must be at least 3 characters').optional(),
    completionPercent: z.coerce.number().min(0).max(100).optional(),
    attachment: attachmentSchema.optional(),
  })
  .strict()
  .superRefine((body, ctx) => {
    if (Object.keys(body).length === 0) return;
    ['description', 'completionPercent'].forEach((field) => {
      if (body[field] === undefined) ctx.addIssue({ code: z.ZodIssueCode.custom, path: [field], message: `${field} is required with a final reply` });
    });
  })
  .optional()
  .transform((body) => body ?? {});

// POST /tasks/:id/acknowledge — no body at all: the receipt confirmed is always the caller's own.
const acknowledgeTaskSchema = z
  .object({})
  .strict()
  .optional()
  .transform((body) => body ?? {});

module.exports = {
  createTaskSchema,
  closeTaskSchema,
  acknowledgeTaskSchema,
  updateTaskSchema,
  listTasksQuerySchema,
  taskFilterFields,
  isMostImportantQueryField,
  editSyntheticRatingSchema,
  removeSyntheticRatingSchema,
};
