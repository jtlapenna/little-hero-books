import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { verifyBearerAuth } from '@/lib/auth';
import { readBoundedRequestText, RequestBodyError } from '@/lib/request-body';
import { observeWorkflowFailure } from '@/lib/workflow-failure-observer';

export const dynamic = 'force-dynamic';
const Body = z.object({
  executionId: z.string().regex(/^\d{1,30}$/),
  phase: z.enum(['report', 'recover']),
}).strict();

export async function POST(request: NextRequest) {
  if (!verifyBearerAuth(request).ok) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const input = await readBoundedRequestText(request, 1024).then(text => Body.parse(JSON.parse(text)))
    .catch(error => error instanceof RequestBodyError ? error.status : 400);
  if (typeof input === 'number') return NextResponse.json({ error: 'Invalid failure event' }, { status: input });
  try {
    return NextResponse.json(await observeWorkflowFailure(input.executionId, input.phase));
  } catch {
    return NextResponse.json({ error: 'Could not verify or record the stopped workflow' }, { status: 503 });
  }
}
