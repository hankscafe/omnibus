// __tests__/helpers/smart-match-scan.ts
//
// Runs the Smart Matcher's auto-scan to its end. The scan pauses 1.5 s after each row, so a test that ends once
// it has seen its suggestion leaves the scan to finish in a page that's gone, and "window is not defined" then
// fails the whole run although every test passed (CI, beta.066). The pause is cut short here and the scan
// waited for. Needs vi.unstubAllGlobals() in afterEach, and a `toast` that's cleared before each test.
import { expect, type Mock } from 'vitest';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { stubImmediateTimers } from './fetch';

export const autoScan = async (toast: Mock) => {
    stubImmediateTimers(1500);
    fireEvent.click(screen.getByRole('button', { name: /Start Auto-Scan/ }));
    await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: 'Scan Complete' })), { timeout: 5000 });
};
