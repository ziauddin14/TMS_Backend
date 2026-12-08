const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const request = require('supertest');
const app = require('../../src/app');
const env = require('../../src/config/env');
const { connect, closeDatabase, clearDatabase } = require('../helpers/db');
const User = require('../../src/models/User');
const Task = require('../../src/models/Task');
const Notification = require('../../src/models/Notification');
const ActivityEvent = require('../../src/models/ActivityEvent');
const activityService = require('../../src/services/activity.service');
const { runReminderEngine } = require('../../src/services/reminder-engine.service');

// "انتہائی اہم کام" (Task.isMostImportant): an admin's label on create/edit, read as false when
// absent, a GET /tasks filter — and NOTHING else: no status, percent, timeStatus, rating, receipt
// or notification changes, and an old task never gets the field written onto it.
beforeAll(async () => connect());
afterEach(async () => {
  await activityService.flushForTests();
  await clearDatabase();
});
afterAll(async () => closeDatabase());

const DAY = 24 * 60 * 60 * 1000;
const daysFromNow = (n) => new Date(Date.now() + n * DAY);
const tokenFor = (user) => jwt.sign({ sub: user.id, role: user.role }, env.JWT_SECRET, { expiresIn: env.JWT_EXPIRES_IN });
const auth = (user) => ({ Authorization: `Bearer ${tokenFor(user)}` });

let counter = 0;
async function makeUser(role = 'user') {
  counter += 1;
  return User.create({
    name: role === 'admin' ? 'منتظم' : `ذمہ دار ${counter}`,
    email: `mi${counter}-${new mongoose.Types.ObjectId()}@x.com`,
    responsibility: 'R',
    role,
  });
}

// An existing task exactly as the database holds it today: inserted raw, no isMostImportant field.
async function insertOldTask(admin, assignees, extra = {}) {
  counter += 1;
  const doc = {
    codeNumber: `2612${String(counter).padStart(2, '0')}`,
    title: 'پرانا کام',
    assignees: assignees.map((u) => u._id),
    responsibility: 'R',
    deadline: daysFromNow(5),
    status: 'ongoing',
    completionPercent: 40,
    lastUpdateAt: daysFromNow(-1),
    timeStatus: { type: 'remaining', days: 5 },
    performanceRating: '-',
    createdBy: admin._id,
    closedBy: null,
    closedAt: null,
    createdAt: daysFromNow(-10),
    updatedAt: daysFromNow(-1),
    ...extra,
  };
  const { insertedId } = await Task.collection.insertOne(doc);
  return Task.collection.findOne({ _id: insertedId });
}
const raw = (id) => Task.collection.findOne({ _id: id });
const create = (admin, body) => request(app).post('/api/v1/tasks').set(auth(admin)).send(body);
const patch = (user, id, body) => request(app).patch(`/api/v1/tasks/${id}`).set(auth(user)).send(body);
const newTaskBody = (assignee, extra = {}) => ({ title: 'نیا کام', assignees: [assignee.id], responsibility: 'R', deadline: daysFromNow(7), ...extra });

describe('create: the label is optional and only an admin sets it', () => {
  it('ticked: stored true and returned true', async () => {
    const admin = await makeUser('admin');
    const user = await makeUser();
    const res = await create(admin, newTaskBody(user, { isMostImportant: true }));
    expect(res.status).toBe(201);
    expect(res.body.data.isMostImportant).toBe(true);
    expect((await raw(new mongoose.Types.ObjectId(res.body.data.id))).isMostImportant).toBe(true);
  });

  it('not sent, or false: no field stored at all, returned false', async () => {
    const admin = await makeUser('admin');
    const user = await makeUser();
    for (const extra of [{}, { isMostImportant: false }]) {
      // eslint-disable-next-line no-await-in-loop
      const res = await create(admin, newTaskBody(user, extra));
      expect(res.status).toBe(201);
      expect(res.body.data.isMostImportant).toBe(false);
      // eslint-disable-next-line no-await-in-loop
      expect(await raw(new mongoose.Types.ObjectId(res.body.data.id))).not.toHaveProperty('isMostImportant');
    }
  });

  it.each([['yes'], [1], ['true'], [null]])('rejects a non-boolean (%p) with 400', async (value) => {
    const admin = await makeUser('admin');
    const user = await makeUser();
    const res = await create(admin, newTaskBody(user, { isMostImportant: value }));
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('VALIDATION_ERROR');
    expect(await Task.countDocuments()).toBe(0);
  });

  it('a Zimmedar cannot create (and so cannot label) a task: 403', async () => {
    const user = await makeUser();
    const res = await create(user, newTaskBody(user, { isMostImportant: true }));
    expect(res.status).toBe(403);
    expect(await Task.countDocuments()).toBe(0);
  });

  it('the rest of a new task is exactly what it is without the label', async () => {
    const admin = await makeUser('admin');
    const user = await makeUser();
    const withLabel = (await create(admin, newTaskBody(user, { isMostImportant: true }))).body.data;
    const assignedNoticesAfterFirst = await Notification.countDocuments({ type: 'TASK_ASSIGNED' });
    const without = (await create(admin, newTaskBody(user))).body.data;
    const pick = (t) => ({
      status: t.status,
      completionPercent: t.completionPercent,
      timeStatus: t.timeStatus,
      performanceRating: t.performanceRating,
      receipt: { required: t.receipt.required, acknowledged: t.receipt.acknowledged, people: t.receipt.people.length },
    });
    expect(pick(withLabel)).toEqual(pick(without));
    // One assignment notice each — the label adds none.
    expect(assignedNoticesAfterFirst).toBe(1);
    expect(await Notification.countDocuments({ type: 'TASK_ASSIGNED' })).toBe(2);
  });
});

describe('edit: the label only, nothing else', () => {
  it('ticking an old task changes only isMostImportant (and updatedAt): no status, %, timeStatus, rating, receipt, notification', async () => {
    const admin = await makeUser('admin');
    const user = await makeUser();
    const before = await insertOldTask(admin, [user]);
    const notificationsBefore = await Notification.countDocuments();

    const res = await patch(admin, before._id, { isMostImportant: true });

    expect(res.status).toBe(200);
    expect(res.body.data.isMostImportant).toBe(true);
    const after = await raw(before._id);
    // eslint-disable-next-line no-unused-vars
    const { isMostImportant, updatedAt: _after, ...rest } = after;
    // eslint-disable-next-line no-unused-vars
    const { updatedAt: _before, ...restBefore } = before;
    expect(isMostImportant).toBe(true);
    expect(rest).toEqual(restBefore);
    expect(await Notification.countDocuments()).toBe(notificationsBefore);
  });

  it('un-ticking: back to false; un-ticking a task never marked writes nothing', async () => {
    const admin = await makeUser('admin');
    const user = await makeUser();
    const marked = await insertOldTask(admin, [user], { isMostImportant: true });
    const res = await patch(admin, marked._id, { isMostImportant: false });
    expect(res.body.data.isMostImportant).toBe(false);
    expect((await raw(marked._id)).isMostImportant).toBe(false);

    const never = await insertOldTask(admin, [user]);
    await patch(admin, never._id, { isMostImportant: false });
    expect(await raw(never._id)).not.toHaveProperty('isMostImportant');
  });

  it('a Zimmedar cannot set it: 403 and the task is untouched', async () => {
    const admin = await makeUser('admin');
    const user = await makeUser();
    const before = await insertOldTask(admin, [user]);
    const res = await patch(user, before._id, { isMostImportant: true });
    expect(res.status).toBe(403);
    expect(await raw(before._id)).toEqual(before);
  });

  it('a closed task stays read-only (the existing guard): 400, untouched', async () => {
    const admin = await makeUser('admin');
    const user = await makeUser();
    const closed = await insertOldTask(admin, [user], { status: 'closed', closedAt: daysFromNow(-1), closedBy: admin._id });
    const res = await patch(admin, closed._id, { isMostImportant: true });
    expect(res.status).toBe(400);
    expect(await raw(closed._id)).toEqual(closed);
  });

  it('the activity log records the change by field name (TASK_EDITED), like any other edit', async () => {
    const admin = await makeUser('admin');
    const user = await makeUser();
    const task = await insertOldTask(admin, [user]);
    await patch(admin, task._id, { isMostImportant: true });
    await activityService.flushForTests();
    const events = await ActivityEvent.find({ type: 'TASK_EDITED' }).lean();
    expect(events).toHaveLength(1);
    expect(events[0].metadata.fields).toEqual(['isMostImportant']);
  });
});

describe('old tasks are never written to', () => {
  it('serialized as false, and the stored document is byte-for-byte unchanged after GET, another edit and the reminder engine', async () => {
    const admin = await makeUser('admin');
    const user = await makeUser();
    // Stale stored timeStatus, so the daily engine really saves this task.
    const old = await insertOldTask(admin, [user], { timeStatus: { type: 'remaining', days: 9 } });

    const got = await request(app).get(`/api/v1/tasks/${old._id}`).set(auth(admin));
    expect(got.body.data.isMostImportant).toBe(false);
    expect(await raw(old._id)).toEqual(old);

    await runReminderEngine();
    const afterEngine = await raw(old._id);
    expect(afterEngine.timeStatus).toEqual({ type: 'remaining', days: 5 });
    expect(afterEngine).not.toHaveProperty('isMostImportant');

    await patch(admin, old._id, { title: 'نیا عنوان' });
    expect(await raw(old._id)).not.toHaveProperty('isMostImportant');
  });
});

describe('GET /tasks ?isMostImportant=', () => {
  it('true: only marked; false: only unmarked (missing field included); absent: everything, as before', async () => {
    const admin = await makeUser('admin');
    const user = await makeUser();
    const marked = await insertOldTask(admin, [user], { isMostImportant: true });
    const unmarkedFalse = await insertOldTask(admin, [user], { isMostImportant: false });
    const old = await insertOldTask(admin, [user]);
    const codes = async (query) =>
      (await request(app).get(`/api/v1/tasks${query}`).set(auth(admin))).body.data.map((t) => t.codeNumber).sort();

    expect(await codes('?isMostImportant=true')).toEqual([marked.codeNumber]);
    expect(await codes('?isMostImportant=false')).toEqual([unmarkedFalse.codeNumber, old.codeNumber].sort());
    expect(await codes('')).toEqual([marked.codeNumber, unmarkedFalse.codeNumber, old.codeNumber].sort());
  });

  it('a Zimmedar still only sees their own tasks with the filter', async () => {
    const admin = await makeUser('admin');
    const me = await makeUser();
    const other = await makeUser();
    const mine = await insertOldTask(admin, [me], { isMostImportant: true });
    await insertOldTask(admin, [other], { isMostImportant: true });
    const res = await request(app).get('/api/v1/tasks?isMostImportant=true').set(auth(me));
    expect(res.body.data.map((t) => t.codeNumber)).toEqual([mine.codeNumber]);
  });

  it('rejects anything but "true"/"false" with 400', async () => {
    const admin = await makeUser('admin');
    const res = await request(app).get('/api/v1/tasks?isMostImportant=yes').set(auth(admin));
    expect(res.status).toBe(400);
  });

  it('the dashboard summary and the existing export keep their exact query: the new filter is refused there', async () => {
    const admin = await makeUser('admin');
    expect((await request(app).get('/api/v1/dashboard/summary?isMostImportant=true').set(auth(admin))).status).toBe(400);
    expect((await request(app).get('/api/v1/reports/export?format=excel&isMostImportant=true').set(auth(admin))).status).toBe(400);
  });
});
