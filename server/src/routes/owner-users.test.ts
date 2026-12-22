import { DatabaseSync } from 'node:sqlite';
import Fastify from 'fastify';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { registerOwnerUsers } from './owner-users.js';

let app: ReturnType<typeof Fastify>;
let db: DatabaseSync;
const settings = { absUrl: 'https://source.invalid', absLibraryId: 'lib', absApiKey: 'private-test-key' };
const headers = { authorization: 'Bearer synthetic-owner' };
const url = '/api/owner/users';
const person = {
  id: 'a',
  username: 'Listener',
  type: 'user',
  email: 'private@example.invalid',
  token: 'never-return',
  permissions: { accessExplicitContent: false },
  isActive: true,
  isLocked: false,
  lastSeen: null,
};
const quiet = { ...person, id: 'b', username: 'Quiet', isLocked: true };
const now = Date.now();
const played = {
  id: 's',
  userId: 'a',
  libraryId: 'lib',
  mediaType: 'book',
  libraryItemId: 'book1',
  displayTitle: 'Morning',
  displayAuthor: 'Alex',
  startedAt: now - 10000,
  updatedAt: now,
  timeListening: 100,
};
const guard = async (request: import('fastify').FastifyRequest, reply: import('fastify').FastifyReply) => {
  if (request.headers.authorization !== headers.authorization) reply.code(401).send();
};
beforeEach(() => {
  app = Fastify();
  db = new DatabaseSync(':memory:');
  db.exec(
    'CREATE TABLE listening_events (user_id TEXT,session_id TEXT,item_id TEXT,changed_at INTEGER, seconds REAL)',
  );
});
afterEach(async () => {
  vi.restoreAllMocks();
  await app.close();
  db.close();
});

function setup() {
  registerOwnerUsers(app, guard, db, () => settings);
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (path, opts) => {
    expect(opts?.redirect).toBe('error');
    expect(new Headers(opts?.headers).get('Authorization')).toBe('Bearer private-test-key');
    const target = String(path).split('/api/')[1];
    if (target === 'users' && opts?.method === 'GET') return Response.json({ users: [person, quiet] });
    if (target === 'me') return Response.json({ type: 'root' });
    if (target.startsWith('users/b/listening')) return Response.json({ numPages: 0, page: 0, sessions: [] });
    if (target.startsWith('users/a/listening') && target.endsWith('page=0'))
      return Response.json({
        numPages: 2,
        page: 0,
        sessions: [
          played,
          { ...played, id: 'podcast', mediaType: 'podcast' },
          { ...played, id: 'other', libraryId: 'another' },
          { ...played, id: 'bad', userId: 'b' },
        ],
      });
    if (target.startsWith('users/a/listening') && target.endsWith('page=1'))
      return Response.json({
        numPages: 2,
        page: 1,
        sessions: [
          { ...played, timeListening: 115 },
          { ...played, id: 's2', timeListening: 35, updatedAt: now - 40 * 86400000 },
        ],
      });
    if (target.startsWith('items/book2'))
      return Response.json({
        id: 'book2',
        mediaType: 'book',
        libraryId: 'lib',
        media: { metadata: { title: 'Evening', authorName: 'Sam' } },
      });
    if (target === 'users/a' && opts?.method === 'PATCH')
      return Response.json({
        user: {
          ...person,
          permissions: { accessExplicitContent: true },
        },
      });
    if (target === 'users' && opts?.method === 'POST')
      return Response.json({
        user: {
          ...person,
          id: 'new',
          username: 'new',
          permissions: { accessExplicitContent: true, accessAllLibraries: false },
          librariesAccessible: ['lib'],
        },
      });
    throw new Error('Unexpected request');
  });
}

it('keeps listener histories and permissions behind owner authentication', async () => {
  const network = setup();
  for (const method of ['GET', 'PATCH', 'POST'] as const) {
    expect(
      (await app.inject({ method, url: method === 'PATCH' ? url + '/a/explicit' : url })).statusCode,
    ).toBe(401);
  }
  expect(network).not.toHaveBeenCalled();
});

it('counts distinct cumulative sessions only once and includes zero-activity and local-only records', async () => {
  const network = setup();
  const put = db.prepare('INSERT INTO listening_events VALUES(?,?,?,?,?)');
  put.run('a', 's', 'book1', now, 55);
  put.run('a', 's', 'book1', now, 60);
  put.run('a', 'local', 'book2', now - 12000, 12);
  put.run('deleted', 'stale', 'book1', now, 100);
  const response = await app.inject({ url, headers });
  expect(response.headers['cache-control']).toBe('no-store');
  expect(response.json()).toMatchObject({
    source: 'both',
    users: [
      {
        username: 'Listener',
        allowExplicit: false,
        bookCount: 2,
        seconds: 162,
        seconds30d: 127,
        books: [
          { title: 'Morning', seconds: 150, author: 'Alex' },
          { title: 'Evening', seconds: 12 },
        ],
      },
      { username: 'Quiet', disabled: true, books: [], seconds: 0 },
    ],
  });
  expect(response.body).not.toMatch(/private-test-key|private@example|never-return/);
  expect(network.mock.calls.every(([, opts]) => opts?.method === 'GET')).toBe(true);
});

it('only submits the selected boolean and rejects unrelated permission changes', async () => {
  const network = setup();
  const change = (payload: object) =>
    app.inject({ method: 'PATCH', url: url + '/a/explicit', headers, payload });
  expect((await change({ allowExplicit: 'true' })).statusCode).toBe(400);
  expect((await change({ allowExplicit: true, type: 'root' })).statusCode).toBe(400);
  expect(network).not.toHaveBeenCalled();
  expect((await change({ allowExplicit: true })).json()).toEqual({ allowExplicit: true });
  const write = network.mock.calls.find(([, opts]) => opts?.method === 'PATCH')!;
  expect(write[0]).toBe('https://source.invalid/api/users/a');
  expect(JSON.parse(String(write[1]?.body))).toEqual({ permissions: { accessExplicitContent: true } });
});

it('defaults new listeners to allowed, grants only the audiobook library, and rejects duplicate names', async () => {
  const network = setup();
  const add = (username: string) =>
    app.inject({ method: 'POST', url, headers, payload: { username, password: 'a synthetic example only' } });
  expect((await add(' listener ')).statusCode).toBe(409);
  expect((await add('new')).json()).toEqual({ ok: true });
  const write = network.mock.calls.find(([, opts]) => opts?.method === 'POST')!;
  expect(JSON.parse(String(write[1]?.body))).toMatchObject({
    type: 'user',
    isActive: true,
    permissions: { accessExplicitContent: true, accessAllLibraries: false },
    librariesAccessible: ['lib'],
  });
});

it('uses local per-account listening deltas after cutover, independently of the old server', async () => {
  db.exec(
    "CREATE TABLE local_listening_events(listener,item,listened,changed);INSERT INTO local_listening_events VALUES('a','one',14,1)",
  );
  const setAccess = vi.fn();
  registerOwnerUsers(app, guard, db, () => settings, {
    listeners: () => [
      {
        id: 'a',
        username: 'Lee',
        disabled: false,
        allowExplicit: true,
        canEditExplicit: true,
        lastSeen: null,
      },
    ],
    books: async () => [{ id: 'one', title: 'Book', author: 'A' }],
    setAccess,
  });
  const network = vi.spyOn(globalThis, 'fetch');
  expect((await app.inject({ url, headers })).json()).toMatchObject({
    source: 'audiostream',
    users: [{ seconds: 14, seconds30d: 0, books: [{ title: 'Book', seconds: 14 }] }],
  });
  expect(
    (
      await app.inject({
        url: url + '/a/explicit',
        headers,
        method: 'PATCH',
        payload: { allowExplicit: false },
      })
    ).statusCode,
  ).toBe(200);
  expect(setAccess).toHaveBeenCalledWith('a', false);
  expect(network).not.toHaveBeenCalled();
});

it('refuses to change a different live root even if the cookie contains a stale role', async () => {
  app.addHook('onRequest', async (request: import('fastify').FastifyRequest) => {
    request.session = { absToken: 'synthetic', user: { id: 'former', type: 'root', username: 'former' } };
  });
  const network = setup();
  network.mockResolvedValueOnce(Response.json({ users: [{ ...person, type: 'root' }] }));
  const response = await app.inject({
    method: 'PATCH', url: url + '/a/explicit', headers, payload: { allowExplicit: true },
  });
  expect(response.statusCode).toBe(403);
  expect(network).toHaveBeenCalledTimes(1);
});

it('does not write to a changed source while the rollout is active', async () => {
  db.exec("CREATE TABLE rollout_source(id, url, library); INSERT INTO rollout_source VALUES(1,'https://old.invalid','lib')");
  const network = setup();
  const response = await app.inject({
    method: 'PATCH', url: url + '/a/explicit', headers, payload: { allowExplicit: true },
  });
  expect(response.statusCode).toBeGreaterThanOrEqual(400);
  expect(network).not.toHaveBeenCalled();
});
