import type { QualityProfile } from '@audiostream/shared';

const names: Record<string,string> = {english:'en',eng:'en',spanish:'es',spa:'es',french:'fr',fra:'fr',german:'de',deu:'de',chinese:'zh',mandarin:'zh',zho:'zh',italian:'it',japanese:'ja',dutch:'nl',russian:'ru',portuguese:'pt',polish:'pl',swedish:'sv'};
export function languageCode(value?:string | null) {
  const label = value?.trim().toLowerCase();
  if (!label || ['unknown','und','unspecified','n/a'].includes(label)) return undefined;
  return names[label] ?? label.split(/[-_]/)[0];
}

export function narrationLanguage(profile:QualityProfile, title:string, spoken?:string|null, original?:string|null) {
  const reported = languageCode(spoken);
  let inferred: string | undefined;
  if (!reported && profile.inferTitleLanguage !== false) {
    if (/[ぁ-ヿ]/u.test(title)) inferred='ja';
    else if (/\p{Script=Han}/u.test(title)) inferred='zh';
    else if (/\b(the|and|with|from|journey)\b/i.test(title)) inferred='en';
    else if (/\b(los|las|del|una)\b/i.test(title)) inferred='es';
    else if (/\b(les|des|une|avec)\b/i.test(title)) inferred='fr';
  }
  const work = languageCode(original);
  const code = reported ?? inferred ?? work ?? profile.fallbackLanguage ?? 'en';
  const evidence = reported ? 'reported' : inferred ? 'inferred from title' : work ? 'original work' : 'assumed from profile';
  const allowed = profile.languageRanks;
  return {code,evidence,eligible:!allowed || Object.hasOwn(allowed,code), rank:allowed?.[code] ?? 25};
}
