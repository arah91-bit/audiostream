import type { DatabaseSync } from 'node:sqlite';
import { qualityRuleIds, type QualityProfile, type QualityProfiles } from '@audiostream/shared';

const defaultProfile: QualityProfile = {
  id: 'default',
  name: 'Default',
  preferInstantPlayback: true,
  rules: qualityRuleIds.map((id) => ({ id, enabled: true })),
};

export class QualityProfileStore {
  constructor(private readonly db: DatabaseSync) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS recording_profiles (
        recording_id TEXT PRIMARY KEY, title TEXT NOT NULL, assigned_at INTEGER NOT NULL, profile_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS recording_language_decisions (
        recording_id TEXT PRIMARY KEY, code TEXT NOT NULL, evidence TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS acquisition_profile_routes (
        route_id TEXT PRIMARY KEY, recording_id TEXT NOT NULL REFERENCES recording_profiles(recording_id)
      );
      CREATE TABLE IF NOT EXISTS quality_profiles (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        configuration_json TEXT NOT NULL
      );
    `);
  }

  read(): QualityProfiles {
    const row = this.db.prepare('SELECT configuration_json FROM quality_profiles WHERE id = 1').get();
    return row
      ? JSON.parse(String(row.configuration_json)) as QualityProfiles
      : { activeProfileId: defaultProfile.id, profiles: [defaultProfile] };
  }

  active(): QualityProfile {
    const { activeProfileId, profiles } = this.read();
    return profiles.find((profile) => profile.id === activeProfileId) ?? defaultProfile;
  }

  assign(recordingId: string, title: string, routeIds: string[]) {
    this.db.exec('SAVEPOINT assign_profile');
    try {
      this.db.prepare('INSERT OR IGNORE INTO recording_profiles VALUES(?,?,?,?)')
        .run(recordingId, title, Date.now(), JSON.stringify(this.active()));
      const insert = this.db.prepare('INSERT OR IGNORE INTO acquisition_profile_routes VALUES(?,?)');
      for (const route of routeIds) insert.run(route, recordingId);
      this.db.exec('RELEASE assign_profile');
    } catch (error) {
      this.db.exec('ROLLBACK TO assign_profile; RELEASE assign_profile');
      throw error;
    }
  }

  noteLanguage(id:string,code:string,evidence:string) {
    this.db.prepare('INSERT OR REPLACE INTO recording_language_decisions VALUES(?,?,?)').run(id,code,evidence);
  }

  assignments() {
    return this.db.prepare('SELECT * FROM recording_profiles LEFT JOIN recording_language_decisions USING(recording_id) ORDER BY assigned_at DESC').all().map(row => ({
      id: String(row.recording_id), title: String(row.title), assignedAt: Number(row.assigned_at),
      language: row.code ? String(row.code) + ' · ' + String(row.evidence) : undefined,
      profile: JSON.parse(String(row.profile_json)) as QualityProfile,
    }));
  }

  reassign(id: string, profile: QualityProfile) {
    return this.db.prepare('UPDATE recording_profiles SET profile_json=?, assigned_at=? WHERE recording_id=?')
      .run(JSON.stringify(profile),Date.now(),id).changes > 0;
  }

  forRoute(id: string): QualityProfile {
    const row = this.db.prepare(`SELECT profile_json FROM acquisition_profile_routes
      JOIN recording_profiles USING(recording_id) WHERE route_id=?`).get(id);
    return row ? JSON.parse(String(row.profile_json)) as QualityProfile : this.active();
  }

  save(settings: QualityProfiles): void {
    this.db.prepare(`
      INSERT INTO quality_profiles (id, configuration_json) VALUES (1, ?)
      ON CONFLICT (id) DO UPDATE SET configuration_json = excluded.configuration_json
    `).run(JSON.stringify(settings));
  }
}
