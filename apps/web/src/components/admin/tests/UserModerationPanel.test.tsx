import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import { UserModerationPanel } from '../UserModerationPanel';

const REASON = 'Repeated abusive messages reported by hosts';

function fillReason(text: string) {
  fireEvent.change(screen.getByLabelText('Reason'), { target: { value: text } });
}

describe('UserModerationPanel', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  const onChanged = vi.fn();

  beforeEach(() => {
    localStorage.setItem('token', 'admin-token');
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    onChanged.mockClear();
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  it('shows the current state and what suspension will do before anything is submitted', () => {
    render(<UserModerationPanel userId="u-1" status="active" onChanged={onChanged} />);

    const text = document.body.textContent ?? '';
    expect(text).toContain('Current state: Active');
    expect(text).toContain('Suspending this account will:');
    expect(text).toContain('The user cannot sign in until the account is restored.');
    expect(text).toContain('Existing bookings are not cancelled');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses a reason shorter than 10 characters without calling the API', async () => {
    render(<UserModerationPanel userId="u-1" status="active" onChanged={onChanged} />);
    fillReason('too short');
    fireEvent.click(screen.getByRole('button', { name: 'Suspend account' }));

    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toContain('at least 10 characters');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('requires a second admin ID before a suspension is sent', async () => {
    render(<UserModerationPanel userId="u-1" status="active" onChanged={onChanged} />);
    fillReason(REASON);
    fireEvent.click(screen.getByLabelText(/I understand the consequences/));
    fireEvent.click(screen.getByRole('button', { name: 'Suspend account' }));

    expect((await screen.findByRole('alert')).textContent).toContain("second admin's user ID");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('sends the suspension with the approval header and reports success', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ status: 'suspended' }),
    });
    render(<UserModerationPanel userId="u-1" status="active" onChanged={onChanged} />);

    fillReason(REASON);
    fireEvent.change(screen.getByLabelText("Second admin's user ID"), { target: { value: 'approver-9' } });
    fireEvent.click(screen.getByLabelText(/I understand the consequences/));
    fireEvent.click(screen.getByRole('button', { name: 'Suspend account' }));

    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toMatch(/\/api\/v1\/admin\/users\/u-1\/suspend$/);
    expect(init.method).toBe('POST');
    expect(init.headers['X-Approval-Actor']).toBe('approver-9');
    expect(init.headers.Authorization).toBe('Bearer admin-token');
    expect(JSON.parse(init.body)).toEqual({ reason: REASON, confirmed: true });
    expect(screen.getByRole('status').textContent).toContain('Account suspended.');
  });

  it('shows the server message when the request is refused', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 409,
      json: async () => ({ error: { code: 'ACTIVE_BOOKINGS', message: 'User has active bookings.' } }),
    });
    render(<UserModerationPanel userId="u-1" status="active" onChanged={onChanged} />);

    fillReason(REASON);
    fireEvent.change(screen.getByLabelText("Second admin's user ID"), { target: { value: 'approver-9' } });
    fireEvent.click(screen.getByLabelText(/I understand the consequences/));
    fireEvent.click(screen.getByRole('button', { name: 'Suspend account' }));

    expect((await screen.findByRole('alert')).textContent).toBe('User has active bookings.');
    expect(onChanged).not.toHaveBeenCalled();
  });

  it('shows restoration for a suspended account with the reason on record, and needs no approver', async () => {
    fetchMock.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({}) });
    render(
      <UserModerationPanel
        userId="u-1"
        status="suspended"
        suspendedAt="2026-12-01T00:00:00Z"
        suspensionReason="Chargeback abuse"
        onChanged={onChanged}
      />,
    );

    const text = document.body.textContent ?? '';
    expect(text).toContain('Current state: Suspended');
    expect(text).toContain('Reason on record: Chargeback abuse');
    expect(text).toContain('Restoring this account will:');
    expect(screen.queryByLabelText("Second admin's user ID")).toBeNull();

    fillReason('Appeal upheld after review');
    fireEvent.click(screen.getByLabelText(/I understand the consequences/));
    fireEvent.click(screen.getByRole('button', { name: 'Restore account' }));

    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toMatch(/\/users\/u-1\/activate$/);
    expect(init.headers['X-Approval-Actor']).toBeUndefined();
  });
});
