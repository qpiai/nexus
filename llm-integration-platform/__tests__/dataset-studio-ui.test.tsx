import { TextEncoder, TextDecoder } from 'util';
Object.assign(global, { TextEncoder, TextDecoder });

import React from 'react';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { SyntheticDataEditor } from '@/components/pipeline/synthetic-data-editor';
import { DRAFT_KEY } from '@/lib/dataset-studio';

jest.mock('@/components/notifications', () => ({ useNotifications: () => ({ addNotification: jest.fn() }) }));

const sample = (i: number) => ({ instruction: `Question ${i} about Python`, input: '', output: `Answer number ${i} is long enough to be fine.` });
const sampleEvent = (i: number) => `event: sample\ndata: ${JSON.stringify({ index: i, sample: sample(i) })}\n\n`;
const complete = (o: Record<string, unknown>) => `event: complete\ndata: ${JSON.stringify(o)}\n\nevent: done\ndata: {}\n\n`;

/** A streamed response, deliberately cut into small pieces that split events in the middle. */
function sseResponse(text: string, piece = 41) {
  const enc = new TextEncoder();
  const chunks: string[] = [];
  for (let i = 0; i < text.length; i += piece) chunks.push(text.slice(i, i + piece));
  let k = 0;
  return { ok: true, status: 200, body: { getReader: () => ({ read: async () => (k < chunks.length ? { done: false, value: enc.encode(chunks[k++]) } : { done: true, value: undefined }) }) } };
}
const json = (status: number, body: unknown) => ({ ok: status < 400, status, json: async () => body });

const realFetch = global.fetch;
beforeEach(() => { localStorage.clear(); });
afterEach(() => { global.fetch = realFetch; });

async function generate(count: number, stream: string) {
  const onSave = jest.fn(); const onClose = jest.fn();
  global.fetch = jest.fn(async () => sseResponse(stream)) as never;
  render(<SyntheticDataEditor onSave={onSave} onClose={onClose} />);
  fireEvent.change(screen.getByLabelText(/Topic/i), { target: { value: 'Python basics' } });
  fireEvent.click(within(screen.getByRole('group', { name: 'Number of examples' })).getByRole('button', { name: new RegExp(`^${count}(?!\\d)`) }));
  fireEvent.click(screen.getByRole('button', { name: new RegExp(`Create ${count} examples`) }));
  await screen.findByRole('dialog', { name: 'Dataset Studio' });
  return { onSave, onClose };
}

describe('Dataset Studio', () => {
  it('shows all 25 samples even when the network splits events mid-way (the old reader lost some)', async () => {
    const stream = Array.from({ length: 25 }, (_, i) => sampleEvent(i)).join('') + complete({ reason: 'done', total: 25, requested: 25, partial: false, message: 'Generated 25 samples' });
    await generate(25, stream);
    expect(screen.getByText(/25 examples/)).toBeInTheDocument();
    expect(screen.getAllByRole('option')).toHaveLength(25);
    expect(screen.queryByText(/Generate the remaining/)).toBeNull();
  });

  it('keeps a partial result, says why, and offers to generate the rest', async () => {
    const stream = Array.from({ length: 13 }, (_, i) => sampleEvent(i)).join('') +
      complete({ reason: 'rate_limit', total: 13, requested: 25, partial: true, message: "Stopped at 13 of 25: the AI provider's free rate limit was reached. Your 13 samples are kept." });
    await generate(25, stream);
    expect(screen.getAllByRole('option')).toHaveLength(13);
    expect(screen.getByRole('status')).toHaveTextContent(/13 of 25/);
    expect(screen.getByRole('button', { name: /Generate the remaining 12/ })).toBeInTheDocument();
  });

  it('"Save & start training" saves, then asks to train', async () => {
    const stream = Array.from({ length: 10 }, (_, i) => sampleEvent(i)).join('') + complete({ reason: 'done', total: 10, requested: 10, partial: false, message: 'ok' });
    const { onSave } = await generate(10, stream);
    global.fetch = jest.fn(async () => json(200, { name: 'my_set_2026', path: '/out/my_set_2026.json', format: 'alpaca', samples: 10 })) as never;
    fireEvent.click(screen.getByRole('button', { name: /Save & start training/ }));
    await waitFor(() => expect(onSave).toHaveBeenCalledWith('/out/my_set_2026.json', 'my_set_2026', 'alpaca', 10, { train: true }));
    expect(localStorage.getItem(DRAFT_KEY)).toBeNull();
  });

  it('plain "Save" does not start training', async () => {
    const stream = Array.from({ length: 10 }, (_, i) => sampleEvent(i)).join('') + complete({ reason: 'done', total: 10, requested: 10, partial: false, message: 'ok' });
    const { onSave } = await generate(10, stream);
    global.fetch = jest.fn(async () => json(200, { name: 'a', path: '/o/a.json', format: 'alpaca', samples: 10 })) as never;
    fireEvent.click(screen.getByRole('button', { name: /^Save$/ }));
    await waitFor(() => expect(onSave).toHaveBeenCalledWith('/o/a.json', 'a', 'alpaca', 10, { train: false }));
  });

  it('a failed save (server down) shows what to do and never loses the dataset', async () => {
    const stream = Array.from({ length: 10 }, (_, i) => sampleEvent(i)).join('') + complete({ reason: 'done', total: 10, requested: 10, partial: false, message: 'ok' });
    const { onSave } = await generate(10, stream);
    global.fetch = jest.fn(async () => json(500, { error: 'boom' })) as never;
    fireEvent.click(screen.getByRole('button', { name: /Save & start training/ }));
    const alert = await screen.findByRole('alert', undefined, { timeout: 8000 });
    expect(alert).toHaveTextContent(/kept on this device/);
    expect(onSave).not.toHaveBeenCalled();
    await waitFor(() => expect(localStorage.getItem(DRAFT_KEY)).toContain('Question 0'));
    expect(screen.getAllByRole('option')).toHaveLength(10);   // still all there, can press save again
  }, 15000);
});

describe('editing in the studio', () => {
  const initial = { samples: [sample(1), sample(2), sample(3)], format: 'alpaca' as const, name: 'existing' };
  it('opens an existing dataset straight in the studio and edits an answer', () => {
    render(<SyntheticDataEditor initial={initial} onSave={jest.fn()} onClose={jest.fn()} />);
    expect(screen.getByRole('dialog', { name: 'Dataset Studio' })).toBeInTheDocument();
    expect(screen.getByLabelText('Dataset name')).toHaveValue('existing');
    const answer = screen.getByLabelText('The answer you want');
    fireEvent.change(answer, { target: { value: 'A brand new answer that is long enough.' } });
    expect(screen.getByLabelText('The answer you want')).toHaveValue('A brand new answer that is long enough.');
  });
  it('deletes the open example and moves on; navigation works', () => {
    render(<SyntheticDataEditor initial={initial} onSave={jest.fn()} onClose={jest.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Next example' }));
    expect(screen.getByText(/Example 2/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Delete this example' }));
    expect(screen.getAllByRole('option')).toHaveLength(2);
  });
  it('flags a weak answer in plain words', () => {
    render(<SyntheticDataEditor initial={{ samples: [{ instruction: 'What?', input: '', output: 'ok' }], format: 'alpaca' }} onSave={jest.fn()} onClose={jest.fn()} />);
    expect(screen.getAllByText(/very short/i).length).toBeGreaterThan(0);
  });
  it('search filters the list', () => {
    render(<SyntheticDataEditor initial={initial} onSave={jest.fn()} onClose={jest.fn()} />);
    fireEvent.change(screen.getByLabelText('Search examples'), { target: { value: 'Question 2' } });
    expect(screen.getAllByRole('option')).toHaveLength(1);
  });
  it('offers to restore an unsaved dataset from earlier', () => {
    localStorage.setItem(DRAFT_KEY, JSON.stringify({ format: 'alpaca', name: 'old', samples: [sample(9)], at: 1 }));
    render(<SyntheticDataEditor onSave={jest.fn()} onClose={jest.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Open it' }));
    expect(screen.getByRole('dialog', { name: 'Dataset Studio' })).toBeInTheDocument();
    expect(screen.getByLabelText('Dataset name')).toHaveValue('old');
  });
});
