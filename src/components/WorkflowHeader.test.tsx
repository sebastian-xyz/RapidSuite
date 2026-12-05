import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import i18n from '../i18n';
import { WorkflowHeader } from './WorkflowHeader';

describe('WorkflowHeader', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('en');
  });

  it('displays counter and triggers rescan', async () => {
    const onRescan = vi.fn();
    const user = userEvent.setup();
    render(<WorkflowHeader foundCount={3} totalCount={5} scanning={false} onRescan={onRescan} />);

    expect(screen.getByText('3 of 5 found')).toBeInTheDocument();
    const button = screen.getByRole('button', { name: 'Scan again' });
    expect(button).toBeEnabled();

    await user.click(button);
    expect(onRescan).toHaveBeenCalledTimes(1);
  });

  it('shows scanning state and disables rescan button in German', async () => {
    await i18n.changeLanguage('de');
    render(<WorkflowHeader foundCount={0} totalCount={5} scanning={true} onRescan={vi.fn()} />);

    expect(screen.getByText('0 von 5 gefunden')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Suche läuft…' })).toBeDisabled();
  });
});
