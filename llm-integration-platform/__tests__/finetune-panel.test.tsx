import { TextEncoder, TextDecoder } from 'util';
Object.assign(global, { TextEncoder, TextDecoder });

import React from 'react';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { FinetunePanel } from '@/components/pipeline/finetune-panel';

jest.mock('next/navigation', () => ({ useRouter: () => ({ push: jest.fn() }) }));
jest.mock('@/components/notifications', () => ({ useNotifications: () => ({ addNotification: jest.fn() }) }));
jest.mock('@/lib/confetti', () => ({ confettiMedium: jest.fn() }));
jest.mock('recharts', () => ({ LineChart: () => null, Line: () => null, XAxis: () => null, YAxis: () => null, CartesianGrid: () => null, Tooltip: () => null, ResponsiveContainer: ({ children }: { children: React.ReactNode }) => <div>{children}</div> }));

const realFetch = global.fetch;
function mockApi(engine: Record<string, unknown>) {
  global.fetch = jest.fn(async (url: string) => {
    const body = url.includes('/engine') ? engine : url.includes('/status') ? { running: false, logs: [] } : { datasets: [] };
    return { ok: true, status: 200, json: async () => body } as Response;
  }) as never;
}
beforeEach(() => { window.HTMLElement.prototype.scrollIntoView = jest.fn(); sessionStorage.clear(); });
afterEach(() => { global.fetch = realFetch; });

describe('Finetune panel', () => {
  it('guides a newcomer: three steps, and says what to do next', async () => {
    mockApi({ ready: true, gpu: true, engine: 'builtin', message: 'Ready' });
    render(<FinetunePanel />);
    expect(screen.getByRole('navigation', { name: 'Finetuning steps' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Step 1: Pick a model/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Step 2: Add your data/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Step 3: Train/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Next: Pick a model to teach/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Start training/ })).toBeDisabled();
    expect(screen.getByText('Write with AI')).toBeInTheDocument();
    expect(screen.getByText('Upload a file')).toBeInTheDocument();
  });

  it('tapping the "Next" hint jumps to the step that needs attention', async () => {
    mockApi({ ready: true, gpu: true, engine: 'builtin', message: 'Ready' });
    render(<FinetunePanel />);
    fireEvent.click(screen.getByRole('button', { name: /Next: Pick a model to teach/ }));
    expect(window.HTMLElement.prototype.scrollIntoView).toHaveBeenCalled();
  });

  it('explains plainly when the server cannot train, and blocks Start', async () => {
    mockApi({ ready: false, gpu: false, engine: null, message: 'Training libraries are missing (torch). Run: pip install torch transformers peft datasets' });
    render(<FinetunePanel />);
    expect(await screen.findByRole('alert')).toHaveTextContent(/can.t run on this server/i);
    expect(screen.getByRole('alert')).toHaveTextContent(/pip install/);
    expect(screen.getByRole('button', { name: /Start training/ })).toBeDisabled();
  });

  it('warns (but allows) CPU-only training', async () => {
    mockApi({ ready: true, gpu: false, engine: 'builtin', message: 'No graphics card found — training will run on the CPU, which is slow. Small models only.' });
    render(<FinetunePanel />);
    await waitFor(() => expect(screen.getByText(/run on the CPU/)).toBeInTheDocument());
  });

  it('hides the technical recipe until asked', () => {
    mockApi({ ready: true, gpu: true, engine: 'builtin', message: 'Ready' });
    render(<FinetunePanel />);
    expect(screen.queryByText('Finetuning Method')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /How should it learn/ }));
    expect(screen.getByText('Finetuning Method')).toBeInTheDocument();
  });
});
