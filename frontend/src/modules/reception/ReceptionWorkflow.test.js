import { describe, expect, it } from 'vitest';
import { createWorkflow } from '../../core/runtime/WorkflowEngine/createWorkflow';
import { ReceptionWorkflow } from './ReceptionWorkflow';

describe('ReceptionWorkflow network recovery', () => {
  it('returns to the captured form after a failed submission so the operator can retry', () => {
    const workflow = createWorkflow(ReceptionWorkflow);

    workflow.dispatch('QR_SCANNED');
    workflow.dispatch('VALIDATE_OK');
    workflow.dispatch('SUBMIT');
    expect(workflow.getState()).toBe('SUBMITTING');

    workflow.dispatch('FAIL');
    expect(workflow.getState()).toBe('FORM_READY');

    workflow.dispatch('SUBMIT');
    workflow.dispatch('DONE');
    expect(workflow.getState()).toBe('SUCCESS');
  });
});
