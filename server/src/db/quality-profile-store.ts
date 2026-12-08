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

  save(settings: QualityProfiles): void {
    this.db.prepare(`
      INSERT INTO quality_profiles (id, configuration_json) VALUES (1, ?)
      ON CONFLICT (id) DO UPDATE SET configuration_json = excluded.configuration_json
    `).run(JSON.stringify(settings));
  }
}
