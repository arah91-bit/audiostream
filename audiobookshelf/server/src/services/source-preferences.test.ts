import { it, expect } from 'vitest';
import type { QualityProfile } from '@audiostream/shared';
import { openDatabase } from '../db/sqlite.js';
import { searchSelection } from '../db/indexer-priorities.js';
import { compareQuality, labeledReleaseQuality } from './quality-ranking.js';

it('preserves individual choices while a source is disabled and isolates matching Prowlarr IDs', () => {
  const db = openDatabase(':memory:');
  try {
    const disable = db.prepare('INSERT INTO excluded_search_sources VALUES(?,?)');
    disable.run('personal',4);
    disable.run('personal',0);
    expect(searchSelection(db,'personal')(5)).toBe(false);
    expect(searchSelection(db,'public')(4)).toBe(true);
    db.prepare('DELETE FROM excluded_search_sources WHERE indexer_id=0').run();
    expect(searchSelection(db,'personal')(4)).toBe(false);
    expect(searchSelection(db,'personal')(5)).toBe(true);
  } finally { db.close(); }
});

it('uses language and narrator before production style and bitrate when ranking release labels', () => {
  const profile: QualityProfile = {id:'test',name:'test',rules:[],preferInstantPlayback:false,
    preferredLanguage:'en',preferredNarrator:'Jane Reader',productionPreference:'dramatized',preferredBitrateKbps:128};
  const order = ['Spanish 320 kbps','English 320 kbps','English Jane Reader 64 kbps',
    'English Jane Reader Full Cast 64 kbps','English Jane Reader Full Cast 128 kbps'];
  expect([...order].sort((a,b) => compareQuality(labeledReleaseQuality(a),labeledReleaseQuality(b),profile))).toEqual(order.reverse());
});

it('assumes the fallback only after recording, title and work language evidence', async () => {
  const {narrationLanguage} = await import('./narration-language.js');
  const profile:QualityProfile = {id:'en',name:'English',rules:[],preferInstantPlayback:false,languageRanks:{en:1},fallbackLanguage:'en'};
  expect(narrationLanguage(profile,'The Tower','Spanish','en')).toMatchObject({code:'es',eligible:false});
  expect(narrationLanguage(profile,'The Tower',null,'es')).toMatchObject({code:'en',evidence:'inferred from title'});
  expect(narrationLanguage(profile,'1984',null,'es')).toMatchObject({code:'es',evidence:'original work'});
  expect(narrationLanguage(profile,'1984')).toMatchObject({code:'en',eligible:true,evidence:'assumed from profile'});
});
