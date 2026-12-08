const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const request = require('supertest');
const app = require('../../src/app');
const env = require('../../src/config/env');
const { connect, closeDatabase, clearDatabase } = require('../helpers/db');
const User = require('../../src/models/User');
const Task = require('../../src/models/Task');
const ActivityEvent = require('../../src/models/ActivityEvent');
const activityService = require('../../src/services/activity.service');
const mostImportantReportService = require('../../src/services/mostImportantReport.service');

// GET /api/v1/reports/most-important — admin only, PDF or JPEG, the dashboard's filters.
beforeAll(async () => connect());
afterEach(async () => {
  await activityService.flushForTests();
  jest.restoreAllMocks();
  await clearDatabase();
});
afterAll(async () => closeDatabase());

const DAY = 24 * 60 * 60 * 1000;
const tokenFor = (user) => jwt.sign({ sub: user.id, role: user.role }, env.JWT_SECRET, { expiresIn: env.JWT_EXPIRES_IN });
const auth = (user) => ({ Authorization: `Bearer ${tokenFor(user)}` });
function bufferParser(response, callback) {
  const chunks = [];
  response.on('data', (chunk) => chunks.push(chunk));
  response.on('end', () => callback(null, Buffer.concat(chunks)));
}

let counter = 0;
async function makeUser(role = 'user') {
  counter += 1;
  return User.create({ name: `شخص ${counter}`, email: `r${counter}-${new mongoose.Types.ObjectId()}@x.com`, responsibility: 'R', role });
}
async function makeTask(admin, assignees, extra = {}) {
  counter += 1;
  return Task.create({
    codeNumber: `2613${String(counter).padStart(2, '0')}`,
    title: 'اہم کام',
    assignees: assignees.map((u) => u._id),
    responsibility: 'R',
    deadline: new Date(Date.now() + 5 * DAY),
    createdBy: admin._id,
    isMostImportant: true,
    ...extra,
  });
}
const get = (user, query) => request(app).get(`/api/v1/reports/most-important${query}`).set(auth(user)).buffer(true).parse(bufferParser);

describe('GET /reports/most-important', () => {
  it.each([
    ['pdf', 'application/pdf', 'pdf'],
    ['jpeg', 'image/jpeg', 'jpg'],
  ])('format=%s: 200, %s, a named attachment, a real file', async (format, contentType, ext) => {
    const admin = await makeUser('admin');
    const user = await makeUser();
    await makeTask(admin, [user]);

    const res = await get(admin, `?format=${format}`);

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe(contentType);
    expect(res.headers['content-disposition']).toMatch(new RegExp(`^attachment; filename="most-important-report-\\d{4}-\\d{2}-\\d{2}\\.${ext}"$`));
    expect(res.body.length).toBeGreaterThan(1000);
    if (format === 'pdf') expect(res.body.subarray(0, 4).toString()).toBe('%PDF');
    else expect(res.body[0]).toBe(0xff);
  }, 60000);

  it('a Zimmedar gets 403 and no file', async () => {
    const user = await makeUser();
    const res = await get(user, '?format=pdf');
    expect(res.status).toBe(403);
  });

  it('no token: 401', async () => {
    const res = await request(app).get('/api/v1/reports/most-important?format=pdf');
    expect(res.status).toBe(401);
  });

  it.each([[''], ['?format=excel'], ['?format=docx'], ['?format=pdf&isMostImportant=false'], ['?format=pdf&page=2']])(
    'refuses %p with 400',
    async (query) => {
      const admin = await makeUser('admin');
      const res = await get(admin, query);
      expect(res.status).toBe(400);
    }
  );

  it('passes the dashboard filters through (sortBy/sortOrder accepted and ignored) and logs one REPORT_EXPORTED', async () => {
    const admin = await makeUser('admin');
    const user = await makeUser();
    const spy = jest.spyOn(mostImportantReportService, 'generateMostImportantReport').mockResolvedValue({ buffer: Buffer.from('x'), taskCount: 0 });

    const res = await get(admin, `?format=jpeg&assigneeId=${user.id}&status=ongoing&search=abc&sortBy=title&sortOrder=desc`);

    expect(res.status).toBe(200);
    expect(spy).toHaveBeenCalledTimes(1);
    const [, filters, options] = spy.mock.calls[0];
    expect(filters).toEqual({ assigneeId: user.id, status: 'ongoing', search: 'abc' });
    expect(options).toEqual({ format: 'jpeg' });
    await activityService.flushForTests();
    const events = await ActivityEvent.find({ type: 'REPORT_EXPORTED' }).lean();
    expect(events).toHaveLength(1);
    expect(events[0].metadata).toMatchObject({ report: 'most-important', format: 'jpeg' });
  });

  it('writes nothing to any task', async () => {
    const admin = await makeUser('admin');
    const user = await makeUser();
    const task = await makeTask(admin, [user], { timeStatus: { type: 'remaining', days: 99 } });
    const before = await Task.collection.findOne({ _id: task._id });
    await get(admin, '?format=pdf');
    expect(await Task.collection.findOne({ _id: task._id })).toEqual(before);
  }, 60000);
});
