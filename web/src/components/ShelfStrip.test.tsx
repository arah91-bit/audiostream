import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { ShelfStrip } from './ShelfStrip';

it('offers shelf scrolling only for overflow and updates both ends', () => {
  render(<ShelfStrip title="Genres" heading={<h2>Genres</h2>} categories>Fantasy</ShelfStrip>);
  expect(screen.queryByRole('button')).toBeNull();
  const row = screen.getByRole('group', { name: 'Browse categories' });
  const scrollBy = vi.fn();
  Object.defineProperties(row, {
    clientWidth: { value: 300 },
    scrollWidth: { value: 600 },
    scrollBy: { value: scrollBy },
  });
  fireEvent(window, new Event('resize'));
  const left = screen.getByRole('button', { name: 'Scroll Genres left' });
  const right = screen.getByRole('button', { name: 'Scroll Genres right' });
  expect(left).toHaveAttribute('aria-disabled', 'true');
  fireEvent.click(right);
  expect(scrollBy).toHaveBeenCalledWith(expect.objectContaining({ left: 255 }));
  row.scrollLeft = 300;
  fireEvent.scroll(row);
  expect(right).toHaveAttribute('aria-disabled', 'true');
  expect(left).toHaveAttribute('aria-disabled', 'false');
});
