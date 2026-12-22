import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import type { OwnerUser } from '../api';
import { OwnerSetup } from './OwnerSetup';
import { OwnerUsers } from './OwnerUsers';

const listener: OwnerUser = {
  id: 'sam/123', username: 'Sam', disabled: false, allowExplicit: false, canEditExplicit: true,
  lastSeen: 1797511290000, seconds30d: 30, seconds: 5430, bookCount: 2,
  books: [
    {id: 'new', title: 'New book', author: 'New author', seconds: 30, lastPlayed: 1797511290000},
    {id: 'old', title: 'Older book', author: 'Older author', seconds: 5400, lastPlayed: 1685511290000},
  ],
};
const overview = { users: [listener], source: 'both', canCreate: true };

it('opens the Users dashboard section and expands per-book history without acquiring a book', async () => {
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
    if (input === '/api/status') return Response.json({mode:'migration',rollout:true,libraryReady:true,spokarr:false});
    if (input === '/api/owner/ebooks') return Response.json({items:[]});
    if (input === '/api/version') return Response.json({ version: '0.3.1' });
    if (input === '/api/owner/session') return new Response(null, { status: 204 });
    if (input === '/api/owner/configuration') return Response.json({ settings: {}, secretsConfigured: {} });
    if (input === '/api/owner/users') return Response.json(overview);
    return Response.json({}, {status: 404});
  });
  window.history.replaceState(null, '', '/setup#users');
  render(<OwnerSetup />);
  expect(await screen.findByRole('heading', {name:'Users'})).toBeVisible();
  expect(await screen.findByText('New book')).toBeVisible();
  expect(screen.getByText(/across all libraries/)).toBeVisible();
  expect(screen.getByText('30s')).toBeVisible();
  expect(screen.getByText('1h 30m')).toBeVisible();
  expect(screen.getByText('2')).toBeVisible();
  expect(screen.queryByText('Older book')).toBeNull();
  const toggle = screen.getByRole('button', {name:'Listening history for Sam'});
  await userEvent.click(toggle);
  const books = within(screen.getByRole('list', {name:'Books played by Sam'}));
  expect(books.getByText('Older author')).toBeVisible();
  expect(books.getByText('1h 30m')).toBeVisible();
  expect(books.getAllByRole('listitem')[0]).toHaveTextContent('New book');
  await userEvent.click(toggle);
  expect(screen.queryByText('Older book')).toBeNull();
  expect(fetch).toHaveBeenCalledWith('/api/owner/users', expect.objectContaining({cache:'no-store',credentials:'include'}));
  expect(fetch.mock.calls.every(([, init]) => !init?.method || init.method === 'GET')).toBe(true);
});

it('keeps denied accounts unchanged on load, and saves the selected permission in either direction', async () => {
  const fetch = vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(Response.json(overview))
    .mockResolvedValueOnce(Response.json({allowExplicit:true}))
    .mockResolvedValueOnce(Response.json({allowExplicit:false}));
  render(<OwnerUsers />);
  const toggle = await screen.findByRole('switch', {name:'Allow explicit content for Sam'});
  expect(toggle).toHaveAttribute('aria-checked','false');
  expect(fetch).toHaveBeenCalledTimes(1);
  for (const allowExplicit of [true, false]) {
    await userEvent.click(toggle);
    expect(fetch).toHaveBeenLastCalledWith('/api/owner/users/sam%2F123/explicit',expect.objectContaining({
      method:'PATCH', body:JSON.stringify({allowExplicit}),
    }));
    expect(toggle).toHaveAttribute('aria-checked',String(allowExplicit));
  }
});

it('requires a refresh to reconcile an uncertain write without showing an unconfirmed state', async () => {
  vi.spyOn(globalThis,'fetch')
    .mockResolvedValueOnce(Response.json(overview))
    .mockResolvedValueOnce(Response.json({}, {status:502}))
    .mockResolvedValueOnce(Response.json({...overview,users:[{...listener,allowExplicit:true}]}));
  render(<OwnerUsers />);
  const toggle = await screen.findByRole('switch');
  await userEvent.click(toggle);
  expect(await screen.findByRole('alert')).toHaveTextContent('Could not confirm');
  expect(toggle).toHaveAttribute('aria-checked','false');
  expect(toggle).toBeDisabled();
  await userEvent.click(screen.getByRole('button',{name:'Refresh'}));
  expect(toggle).toHaveAttribute('aria-checked','true');
  expect(toggle).toBeEnabled();
});

it('respects read-only accounts and distinguishes unavailable history from silence', async () => {
  vi.spyOn(globalThis,'fetch').mockResolvedValueOnce(Response.json({
    users: [
      {...listener,disabled:true,canEditExplicit:false,historyUnavailable:true},
      {...listener,id:'other',username:'Lee',books:[],bookCount:0,seconds:0,seconds30d:0,lastSeen:null},
    ],
    source:'audiostream',canCreate:false,
  }));
  render(<OwnerUsers />);
  expect(await screen.findByRole('switch',{name:/for Sam/})).toBeDisabled();
  expect(screen.getByText('Disabled')).toBeVisible();
  expect(screen.getByText(/Listening history unavailable/)).toBeVisible();
  expect(screen.queryByText('New book')).toBeNull();
  expect(screen.getByText('No listening history yet.')).toBeVisible();
  expect(screen.queryByText(/across all libraries/)).toBeNull();
  expect(screen.queryByRole('button',{name:'Add user'})).toBeNull();
});

it.each([true, false])('creates a library listener with explicit access set to %s, then refreshes the roster', async allowExplicit => {
  const fetch = vi.spyOn(globalThis,'fetch')
    .mockResolvedValueOnce(Response.json(overview))
    .mockResolvedValueOnce(Response.json({ok:true}))
    .mockResolvedValueOnce(Response.json({...overview,users:[listener,{...listener,id:'new',username:'Taylor',allowExplicit}]}));
  const user = userEvent.setup();
  render(<OwnerUsers />);
  await user.click(await screen.findByRole('button',{name:'Add user'}));
  expect(screen.getByText(/only to the selected audiobook library/)).toBeVisible();
  const checkbox = screen.getByRole('checkbox',{name:'Allow explicit content'});
  expect(checkbox).toBeChecked();
  if (!allowExplicit) await user.click(checkbox);
  expect(screen.getByRole('button', { name: 'Create user' })).toHaveAccessibleDescription(
    allowExplicit ? /selected audiobook library.*Explicit content allowed/ : /selected audiobook library.*Explicit content restricted/
  );
  await user.type(screen.getByLabelText('Username'),' Taylor ');
  await user.type(screen.getByLabelText(/New password/),'synthetic-example');
  await user.click(screen.getByRole('button',{name:'Create user'}));
  expect(fetch).toHaveBeenCalledWith('/api/owner/users',expect.objectContaining({
    method:'POST',body:JSON.stringify({username:'Taylor',password:'synthetic-example',allowExplicit}),
  }));
  expect(await screen.findByRole('switch',{name:/for Taylor/})).toHaveAttribute('aria-checked', String(allowExplicit));
  expect(screen.queryByLabelText(/New password/)).toBeNull();
});

it('checks UTF-8 password length, handles duplicate names and clears the submitted password', async () => {
  const fetch = vi.spyOn(globalThis,'fetch')
    .mockResolvedValueOnce(Response.json(overview))
    .mockResolvedValueOnce(Response.json({}, {status:409}));
  const user = userEvent.setup();
  render(<OwnerUsers />);
  await user.click(await screen.findByRole('button',{name:'Add user'}));
  await user.type(screen.getByLabelText('Username'),'Sam');
  const password = screen.getByLabelText(/New password/);
  await user.type(password,'é'.repeat(37));
  await user.click(screen.getByRole('button',{name:'Create user'}));
  expect(await screen.findByRole('alert')).toHaveTextContent('72 UTF-8 bytes');
  expect(fetch).toHaveBeenCalledTimes(1);
  await user.clear(password);
  await user.type(password,'synthetic-example');
  await user.click(screen.getByRole('button',{name:'Create user'}));
  expect(await screen.findByRole('alert')).toHaveTextContent('username is taken');
  expect(password).toHaveValue('');
  await user.click(screen.getByRole('button',{name:'Cancel'}));
  expect(screen.queryByLabelText(/New password/)).toBeNull();
});


it('combines standalone history and access with invitations, while keeping recovery available during outages', async () => {
  const accounts = [{id:'u1',username:'Sam',status:'active'}];
  let available = true;
  const requests = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    switch (url) {
      case '/api/version': return Response.json({version:'test'});
      case '/api/status': return Response.json({mode:'standalone',libraryReady:true,spokarr:false});
      case '/api/owner/session': return new Response(null,{status:204});
      case '/api/owner/ebooks': return Response.json({items:[]});
      case '/api/owner/configuration': return Response.json({ready:true,settings:{},secretsConfigured:{}});
      case '/api/owner/library': return Response.json({path:'/books',itemCount:2,issues:[]});
      case '/api/owner/accounts':
        if (init?.method !== 'POST') return Response.json({accounts});
        accounts.push({id:'u2',username:'Taylor',status:'pending'});
        return Response.json({code:'invite-fixture'});
      case '/api/owner/users':
        if (!available) return Response.json({}, {status:503});
        return Response.json({source:'audiostream',canCreate:false,
          users:accounts.map(account => ({...listener,...account,allowExplicit:account.id==='u2'}))});
      case '/api/owner/users/u1/explicit': return Response.json({allowExplicit:true});
      default: return Response.json({}, {status:404});
    }
  });
  const user = userEvent.setup();
  render(<OwnerSetup />);
  expect(await screen.findByRole('heading',{name:'Users'})).toBeVisible();
  expect(screen.queryByRole('button',{name:'Add user'})).toBeNull();
  const toggle = await screen.findByRole('switch',{name:/for Sam/});
  expect(toggle).toHaveAttribute('aria-checked','false');
  expect(screen.getByText('New book')).toBeVisible();
  await user.click(toggle);
  expect(toggle).toHaveAttribute('aria-checked','true');
  await user.type(screen.getByLabelText('New username'),'Taylor');
  await user.click(screen.getByRole('button',{name:'Create account'}));
  expect(await screen.findByText('invite-fixture')).toBeVisible();
  expect(await screen.findByRole('switch',{name:/for Taylor/})).toHaveAttribute('aria-checked','true');
  expect(await screen.findByText('Pending setup')).toBeVisible();
  expect(requests).toHaveBeenCalledWith('/api/owner/accounts',expect.objectContaining({
    method:'POST',body:JSON.stringify({username:'Taylor'}),
  }));
  available = false;
  await user.click(screen.getByRole('button',{name:'Refresh list'}));
  expect(await screen.findByRole('alert')).toHaveTextContent('Could not load users');
  await user.click(screen.getByRole('button',{name:'Reset password for Sam'}));
  expect(screen.getByRole('button',{name:'Issue code'})).toBeEnabled();
});
