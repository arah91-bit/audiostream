import { afterEach, expect, it, vi } from 'vitest';
import { PersonalProwlarr, type PersonalRelease } from './personal-prowlarr.js';

const release: PersonalRelease = {
  title: 'Novel', protocol: 'usenet', guid: '1', categories: [{ id: 7020 }],
  downloadUrl: '/42/download?id=123', indexerId: 42,
};
const connection = new PersonalProwlarr({personalProwlarrUrl:'http://local.test',personalProwlarrApiKey:'private'});
afterEach(() => vi.unstubAllGlobals());
function mock(url: string, response?: Response) {
  const request = vi.fn().mockResolvedValueOnce(Response.redirect(url, 301))
    .mockResolvedValueOnce(Response.json([{id:42,enable:true,protocol:'usenet',
      fields:[{name:'baseUrl',value:'https://nzb.test/'}]}]))
    .mockResolvedValueOnce(response);
  vi.stubGlobal('fetch', request);
  return request;
}

it.each(['/getnzb/1','/api?t=get&id=1'])('accepts a direct NZB from the selected indexer at %s', async path => {
  const request = mock('https://nzb.test'+path, new Response('<nzb></nzb>'));
  expect(await connection.payload(release)).toEqual(new TextEncoder().encode('<nzb></nzb>'));
  const [destination, options] = request.mock.calls[2];
  expect(String(destination)).toBe('https://nzb.test'+path);
  expect(options.redirect).toBe('error');
  expect(new Headers(options.headers).has('X-Api-Key')).toBe(false);
});
it.each(['http://nzb.test/getnzb/1','https://different.test/getnzb/1','https://u@nzb.test/getnzb/1',
  'https://nzb.test/other','https://nzb.test/api?t=search'])('blocks unverified redirects to %s',async url => {
  const request = mock(url);
  await expect(connection.payload(release)).rejects.toThrow();
  expect(request.mock.calls.length).toBeLessThanOrEqual(2);
});
it('rejects an error page instead of passing it to the downloader',async()=>{
  mock('https://nzb.test/getnzb/1',new Response('<html>login</html>'));
  await expect(connection.payload(release)).rejects.toThrow();
});
