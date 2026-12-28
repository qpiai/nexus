'use client';

import { useEffect, useState } from 'react';
import { Tour, useFirstVisit, type TourStep } from '@/components/ui/tour';

const STEPS: TourStep[] = [
  { target: 'nav-home', title: 'Welcome to Nexus', body: 'Home shows what is running and what to do next. This quick tour is optional, so skip it any time.' },
  { target: 'nav-pipeline', title: 'Pipeline', body: 'Pick a model, shrink it (quantize), or fine-tune it, all in one place.' },
  { target: 'nav-chat', title: 'Chat', body: 'Talk to any model you have made. Great for a quick test.' },
  { target: 'nav-vision', title: 'Vision', body: 'Train and try image models like object detection.' },
  { target: 'nav-deploy', title: 'Deploy', body: 'Send a model to a phone or computer with one tap.' },
  { target: 'nav-monitor', title: 'Monitor', body: 'Watch your devices, speed and memory live.' },
  { target: 'nav-settings', title: 'Settings', body: 'Your account, API keys for your own apps, and (for admins) AI providers and users all live here.' },
  { target: 'tour-replay', title: 'Replay any time', body: 'Tap here whenever you want to see this tour again.' },
];

/** Optional first-visit tour of the whole app. Replay from the sidebar. */
export function AppTour() {
  const [run, setRun] = useFirstVisit('app');
  const [, force] = useState(0);
  useEffect(() => {
    const start = () => { setRun(true); force(n => n + 1); };
    window.addEventListener('nexus-start-tour', start);
    return () => window.removeEventListener('nexus-start-tour', start);
  }, [setRun]);
  return <Tour id="app" steps={STEPS} run={run} onClose={() => setRun(false)} />;
}
