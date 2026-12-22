import type { DatabaseSync } from 'node:sqlite';
import type { FastifyInstance, preHandlerHookHandler } from 'fastify';
import type { AppConfig } from '../config.js';
import { makeAuthGuard } from '../lib/auth-guard.js';

export function registerReports(app: FastifyInstance, config: AppConfig, db: DatabaseSync, owner: preHandlerHookHandler, version: string) {
  app.post<{Body: {title: string; recording: string; position?: number; message: string}}>('/api/reports', {
    preHandler: makeAuthGuard(config), bodyLimit: 16384, schema: {body: {
      type: 'object', required: ['title','recording','message'], properties: {
        title: {type:'string', maxLength:1024}, recording: {type:'string', maxLength:1024},
        position: {type:'number', minimum:0}, message: {type:'string', pattern:'\\S', maxLength:2000},
      },
    }},
  }, async (request, reply) => {
    const {title, recording, position, message} = request.body;
    db.prepare('INSERT INTO listener_reports(user_id,title,recording,position,message,version,created_at) VALUES(?,?,?,?,?,?,?)')
      .run(request.session!.user.id,title,recording,position ?? null,message.trim(),version,Date.now());
    return reply.code(201).send({ok:true});
  });
  app.get('/api/owner/reports', {preHandler:owner}, async () => db.prepare(
    'SELECT id,title,recording,position,message,version,created_at FROM listener_reports WHERE resolved_at IS NULL ORDER BY id DESC LIMIT 200'
  ).all());
  app.patch<{Params:{id:string}}>('/api/owner/reports/:id', {preHandler:owner}, async (request, reply) => {
    const result = db.prepare('UPDATE listener_reports SET resolved_at=? WHERE id=? AND resolved_at IS NULL').run(Date.now(), request.params.id);
    return result.changes ? {ok:true} : reply.code(404).send({error:'Open report not found.'});
  });
}
