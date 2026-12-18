import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PlaybackSession, SeriesCharacterNote } from '@audiostream/shared';
import { AudioPlayer } from './AudioPlayer';
import { CatalogCollectionView } from './CatalogCollectionView';

describe('Series Character Glossary in CatalogCollectionView', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('loads, adds, edits, and deletes character notes in Series view', async () => {
    const notes: SeriesCharacterNote[] = [
      {
        id: 'note-1',
        seriesKey: 'the stormlight archive',
        seriesName: 'The Stormlight Archive',
        name: 'Kaladin',
        role: 'Bridge Four',
        notes: 'Windrunner',
        createdAt: 100,
        updatedAt: 100,
      },
    ];

    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
        const href = String(url);
        const method = init?.method ?? 'GET';
        if (href.startsWith('/api/series-notes') && method === 'GET') {
          return Response.json({ notes });
        }
        if (href === '/api/series-notes' && method === 'POST') {
          const body = JSON.parse(String(init?.body));
          const created: SeriesCharacterNote = {
            id: 'note-2',
            seriesKey: 'the stormlight archive',
            seriesName: body.seriesName,
            name: body.name,
            role: body.role ?? '',
            notes: body.notes ?? '',
            createdAt: 200,
            updatedAt: 200,
          };
          notes.push(created);
          return Response.json({ note: created }, { status: 201 });
        }
        if (href === '/api/series-notes/note-1' && method === 'PUT') {
          const body = JSON.parse(String(init?.body));
          notes[0] = { ...notes[0], ...body, updatedAt: 300 };
          return Response.json({ note: notes[0] });
        }
        if (href === '/api/series-notes/note-2' && method === 'DELETE') {
          const idx = notes.findIndex((n) => n.id === 'note-2');
          if (idx >= 0) notes.splice(idx, 1);
          return Response.json({ ok: true });
        }
        return Response.json({ error: 'Not found' }, { status: 404 });
      })
    );

    const user = userEvent.setup();
    render(
      <CatalogCollectionView
        type="series"
        name="The Stormlight Archive"
        items={[]}
        loading={false}
        error={null}
        onBack={vi.fn()}
        renderCard={() => null}
      />
    );

    await user.click(screen.getByRole('button', { name: /character glossary/i }));
    expect(await screen.findByText('Kaladin')).toBeInTheDocument();
    expect(screen.getByText('Windrunner')).toBeInTheDocument();

    // Add character
    await user.type(screen.getByLabelText(/character name/i), 'Shallan Davar');
    await user.type(screen.getByLabelText(/role or affiliation/i), 'Lightweaver');
    await user.type(screen.getByLabelText(/character notes/i), 'Scholar from Jah Keved');
    await user.click(screen.getByRole('button', { name: /add character/i }));
    expect(await screen.findByText('Shallan Davar')).toBeInTheDocument();

    // Edit existing character
    await user.click(screen.getByRole('button', { name: /edit kaladin/i }));
    const notesInput = screen.getByLabelText(/edit notes for kaladin/i);
    await user.clear(notesInput);
    await user.type(notesInput, 'Fourth Ideal Windrunner');
    await user.click(screen.getByRole('button', { name: /save character/i }));
    expect(await screen.findByText('Fourth Ideal Windrunner')).toBeInTheDocument();

    // Delete added character
    await user.click(screen.getByRole('button', { name: /delete shallan davar/i }));
    await waitFor(() => {
      expect(screen.queryByText('Shallan Davar')).not.toBeInTheDocument();
    });
  });

  it('opens shared series character glossary inside AudioPlayer Now Playing', async () => {
    const notes: SeriesCharacterNote[] = [
      {
        id: 'note-1',
        seriesKey: 'mistborn',
        seriesName: 'Mistborn',
        name: 'Vin',
        role: 'Mistborn',
        notes: 'Uses Allomancy.',
        createdAt: 100,
        updatedAt: 100,
      },
    ];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
        const href = String(url);
        const method = init?.method ?? 'GET';
        if (href.startsWith('/api/series-notes') && method === 'GET') {
          return Response.json({ notes });
        }
        if (href === '/api/series-notes' && method === 'POST') {
          const body = JSON.parse(String(init?.body));
          const created: SeriesCharacterNote = {
            id: 'note-2',
            seriesKey: 'mistborn',
            seriesName: body.seriesName,
            name: body.name,
            role: body.role ?? '',
            notes: body.notes ?? '',
            createdAt: 200,
            updatedAt: 200,
          };
          notes.push(created);
          return Response.json({ note: created }, { status: 201 });
        }
        return Response.json({ ok: true });
      })
    );

    const session: PlaybackSession = {
      sessionId: 'sess-1',
      libraryItemId: 'item-1',
      title: 'The Final Empire',
      authorName: 'Brandon Sanderson',
      narratorName: 'Michael Kramer',
      seriesName: 'Mistborn #1',
      coverUrl: '/api/covers/item-1',
      duration: 3600,
      currentTime: 100,
      chapters: [{ id: 0, start: 0, end: 3600, title: 'Prologue' }],
      tracks: [
        {
          index: 0,
          ino: 'ino-1',
          startOffset: 0,
          duration: 3600,
          mimeType: 'audio/mpeg',
          streamUrl: '/api/player/stream/item-1/ino-1',
        },
      ],
    };

    const user = userEvent.setup();
    render(<AudioPlayer session={session} onClose={vi.fn()} autoPlay={false} expanded />);

    await user.click(screen.getByRole('button', { name: 'Character Glossary' }));
    expect(await screen.findByText('Vin')).toBeInTheDocument();
    expect(screen.getByText('Uses Allomancy.')).toBeInTheDocument();

    await user.type(screen.getByLabelText(/character name/i), 'Sazed');
    await user.type(screen.getByLabelText(/character notes/i), 'Terris Keeper');
    await user.click(screen.getByRole('button', { name: /add character/i }));
    expect(await screen.findByText('Sazed')).toBeInTheDocument();
  });
});
