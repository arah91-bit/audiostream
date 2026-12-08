import { SavedStore } from '../db/saved-store.js';
import { searchSelection, indexerPriorities } from '../db/indexer-priorities.js';
import type { DatabaseSync } from 'node:sqlite';
import type { FastifyInstance, preHandlerHookHandler } from 'fastify';
import { OWNER_COOKIE_NAME, type OwnerAccess } from '../lib/owner-access.js';

export function registerOwnerRoutes(app: FastifyInstance, ownerAccess: OwnerAccess, preHandler: preHandlerHookHandler, db: DatabaseSync, settings: () => Readonly<Record<string,string>>): void {
  const priorities = '/api/owner/indexer-priorities';
  app.get('/api/owner/search-sources', {preHandler}, async () => {
    const config = settings();
    const prowlarr = await Promise.all((['personal','public'] as const).map(async route => {
      const base = config[route+'ProwlarrUrl'];
      const key = config[route+'ProwlarrApiKey'];
      const disabled = new Set(db.prepare('SELECT indexer_id FROM excluded_search_sources WHERE route=?').all(route).map(row => Number(row.indexer_id)));
      const source = { route, enabled: !disabled.has(0) };
      if (!base || !key) return {...source, status:'Unconfigured', indexers:[]};
      try {
        const response = await fetch(new URL('api/v1/indexer',base.replace(/\/?$/, '/')), {
          headers:{'X-Api-Key':key}, redirect:'error', signal:AbortSignal.timeout(8000),
        });
        if (!response.ok) throw new Error();
        const rows = await response.json();
        if (!Array.isArray(rows)) throw new Error();
        const approved = new Set((config.publicProwlarrIndexerIds ?? '').split(',').map(Number));
        const priorities = indexerPriorities(db,route);
        const indexers = rows.filter(row => row?.enable === true && Number.isSafeInteger(row.id) &&
          ['torrent','usenet'].includes(row.protocol) && (route === 'personal' ||
          (row.protocol === 'torrent' && row.privacy === 'public' && approved.has(row.id))))
          .map(row => ({id:Number(row.id), name:String(row.name), protocol:String(row.protocol),
            enabled:!disabled.has(row.id), priority:priorities(row.id)}))
          .sort((a,b) => a.priority-b.priority || a.name.localeCompare(b.name));
        return {...source, status:'Connected', indexers};
      } catch { return {...source,status:'Unavailable',indexers:[]}; }
    }));
    const direct = ['account','spokarr','librivox'].map(route => {
      const configured = route === 'account' ? config.torboxApiKey : route === 'spokarr' ? config.spokarrUrl : config.librivoxEnabled === 'true';
      return {route,enabled:searchSelection(db,route)(0),status:configured ? 'Configured' : 'Unconfigured',indexers:[]};
    });
    return [...prowlarr,...direct];
  });
  app.put<{Body:{route:string; id:number; enabled:boolean}}>('/api/owner/search-sources', {preHandler, schema:{body:{
    type:'object',required:['route','id','enabled'],properties:{route:{enum:['public','personal','account','spokarr','librivox']},
      id:{type:'integer',minimum:0,maximum:2147483647},enabled:{type:'boolean'}}
  }}}, async ({body}) => {
    const sql = body.enabled ? 'DELETE FROM excluded_search_sources WHERE route=? AND indexer_id=?'
      : 'INSERT OR IGNORE INTO excluded_search_sources VALUES(?,?)';
    db.prepare(sql).run(body.route,body.id);
    return {ok:true};
  });
  app.get(priorities, { preHandler }, async () =>
    db.prepare('SELECT route, indexer_id AS id, priority FROM indexer_priorities ORDER BY route, priority, indexer_id').all());
  app.put<{ Body: { route: string; id: number; priority: number } }>(priorities, { preHandler, schema: {
    body: { type: 'object', required: ['route','id','priority'], properties: {
      route: { enum: ['public','personal'] }, id: { type: 'integer', minimum: 1, maximum: 2147483647 },
      priority: { type: 'integer', minimum: 1, maximum: 50 },
    } },
  } }, async ({ body }) => {
    db.prepare(`INSERT INTO indexer_priorities(route,indexer_id,priority) VALUES(?,?,?)
      ON CONFLICT(route,indexer_id) DO UPDATE SET priority=excluded.priority`).run(body.route,body.id,body.priority);
    return { ok: true };
  });
  const saved = new SavedStore(db);
  let lastQueueCheck = -Infinity;
  async function reconcileImports() {
    if (Date.now() - lastQueueCheck < 30000) return;
    lastQueueCheck = Date.now();
    const config = settings();
    if (!config.absUrl || !config.absLibraryId || !config.absApiKey) return;
    const rows = db.prepare(`
      SELECT user_id, book_id, grab_job_id, json_extract(grab_job_json,'$.asins[0]') AS asin
      FROM saved_books WHERE json_valid(grab_job_json)
        AND json_extract(grab_job_json,'$.status')='processing'
    `).all();
    for (const row of rows) {
      if (typeof row.asin !== 'string' || !/^[A-Z0-9]{10}$/i.test(row.asin)) continue;
      const url = new URL(config.absUrl.replace(/\/$/, '') + '/api/libraries/' +
        encodeURIComponent(config.absLibraryId) + '/search');
      url.searchParams.set('q', row.asin);
      try {
        const response = await fetch(url, {headers:{Authorization:'Bearer '+config.absApiKey},
          redirect:'error', signal:AbortSignal.timeout(3000)});
        if (!response.ok) continue;
        const result = await response.json() as {book?: {libraryItem?: {
          id:string; media?:{metadata?:{asin?:string}; duration?:number}
        }}[]};
        const matches = result.book?.map(hit => hit.libraryItem).filter(item =>
          item?.media?.metadata?.asin?.toUpperCase() === String(row.asin).toUpperCase() &&
          Number(item?.media?.duration) > 0);
        if (matches?.length !== 1 || !matches[0]?.id) continue;
        const user = String(row.user_id);
        const entry = saved.get(user, String(row.book_id));
        const job = entry?.unstartedGrab;
        if (entry && job?.id === row.grab_job_id && job.status === 'processing') {
          saved.updateGrab(user, entry.book, {...job, status:'ready', progress:100,
            libraryItemId:matches[0].id, message:'Ready to play!'});
        }
      } catch (error) {
        app.log.debug({error: error instanceof Error ? error.name : 'unknown'}, 'Acquisition queue lookup failed');
      }
    }
  }
  app.get('/api/owner/activity', { preHandler }, async (_request, reply) => {
    reply.header('Cache-Control', 'no-store');
    await reconcileImports();
    const stats = db.prepare(`
      SELECT COUNT(DISTINCT user_id) AS listeners, COUNT(DISTINCT item_id) AS books
      FROM playback_changes WHERE changed_at >= ?
    `).get(Date.now() - 30 * 86400000);
    const grabs = db.prepare(`
      SELECT grab_job_id AS id, json_extract(grab_job_json, '$.title') AS title,
        json_extract(grab_job_json, '$.status') AS status,
        json_extract(grab_job_json, '$.message') AS message, MAX(updated_at) AS updated
      FROM saved_books WHERE grab_job_id IS NOT NULL AND json_valid(grab_job_json)
      GROUP BY grab_job_id ORDER BY updated DESC
    `).all();
    const totals = db.prepare('SELECT COALESCE(sum(seconds),0) AS seconds FROM listening_events WHERE received_at >= ?')
      .get(Date.now() - 30 * 86400000);
    const history = db.prepare('SELECT * FROM acquisition_history ORDER BY updated DESC LIMIT 200').all();
    return { stats: { ...stats, ...totals }, grabs, history };
  });

  app.get('/api/owner/session', { preHandler }, async (_request, reply) => {
    return reply.code(204).send();
  });

  app.post<{ Body: { code?: unknown } }>('/api/owner/claim', { bodyLimit: 1024 }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const code = request.body?.code;
    const token = typeof code === 'string' && ownerAccess.claim(code.trim());
    if (!token) {
      return reply.code(401).send({ error: 'The owner code is invalid, expired, or already used.' });
    }

    return reply.setCookie(OWNER_COOKIE_NAME, token, {
      path: '/api/owner',
      httpOnly: true,
      sameSite: 'strict',
      secure: request.protocol === 'https' || request.headers['x-forwarded-proto'] === 'https',
      maxAge: 30 * 24 * 60 * 60,
    }).code(204).send();
  });
}
