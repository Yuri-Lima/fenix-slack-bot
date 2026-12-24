/** The feedback buttons under every agent reply (one action, two values). */
export const FEEDBACK_ACTION = 'feedback';
export const GOOD_FEEDBACK = 'good-feedback';
export const BAD_FEEDBACK = 'bad-feedback';

/**
 * Build the feedback buttons blocks for agent responses.
 * @returns {import('@slack/types').KnownBlock[]}
 */
export function buildFeedbackBlocks() {
  return [
    {
      type: 'context_actions',
      elements: [
        {
          type: 'feedback_buttons',
          action_id: FEEDBACK_ACTION,
          positive_button: {
            text: { type: 'plain_text', text: 'Good Response' },
            accessibility_label: 'Submit positive feedback on this response',
            value: GOOD_FEEDBACK,
          },
          negative_button: {
            text: { type: 'plain_text', text: 'Bad Response' },
            accessibility_label: 'Submit negative feedback on this response',
            value: BAD_FEEDBACK,
          },
        },
      ],
    },
  ];
}
