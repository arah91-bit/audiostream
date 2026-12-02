import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { LoginView } from './LoginView';

describe('LoginView', () => {
  it('exposes labeled username and current-password fields for autofill', () => {
    render(<LoginView onSuccess={vi.fn()} />);

    const username = screen.getByLabelText('Username');
    expect(username).toHaveAttribute('name', 'username');
    expect(username).toHaveAttribute('autocomplete', 'username');

    const password = screen.getByLabelText('Password');
    expect(password).toHaveAttribute('name', 'password');
    expect(password).toHaveAttribute('autocomplete', 'current-password');
  });
});
