import { render, screen } from '@testing-library/react';
import { expect, test } from 'bun:test';

import App from './App';

test('shows the sign-in screen when signed out', async () => {
  render(<App />);
  expect(await screen.findByText('サインイン')).toBeInTheDocument();
});
