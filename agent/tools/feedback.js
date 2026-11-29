import { tool } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { FEEDBACK_CATEGORIES, FEEDBACK_SENTIMENTS, feedbackStats, listFeedback } from '../../utils/feedback-store.js';
import { textResult, toolError } from '../../utils/helpers.js';
import { utcDay } from '../../utils/time.js';

// Reading the feedback people gave (utils/feedback-store.js). Owner-only: agent/fenix.js adds these tools for
// owners alone. Saving feedback is a per-request tool in agent/fenix.js, because it records the thread.

export const listFeedbackTool = tool(
  'list_user_feedback',
  'List feedback entries with optional filters. Admin only.',
  {
    category: z.enum(FEEDBACK_CATEGORIES).optional().describe('Filter by category'),
    sentiment: z.enum(FEEDBACK_SENTIMENTS).optional().describe('Filter by sentiment'),
    limit: z.number().min(1).max(100).optional().describe('Max entries to return (default 20)'),
  },
  async ({ category, sentiment, limit }) => {
    try {
      const entries = listFeedback({ category, sentiment, limit: limit || 20 });
      if (entries.length === 0) return textResult('No feedback entries found.');
      const lines = entries.map((e) => {
        const icon =
          e.sentiment === 'positive'
            ? ':green_circle:'
            : e.sentiment === 'negative'
              ? ':red_circle:'
              : ':white_circle:';
        const date = utcDay(new Date(e.ts));
        return `${icon} **${e.category}** (${date}) — ${e.userName}\n> ${e.summary}\n_Actionable:_ ${e.actionable}`;
      });
      return textResult(`**${entries.length} feedback entries:**\n\n${lines.join('\n\n')}`);
    } catch (e) {
      return toolError('Failed to list feedback', e);
    }
  },
);

export const feedbackStatsTool = tool(
  'feedback_stats',
  'Get summary statistics of all user feedback. Admin only.',
  {},
  async () => {
    try {
      const stats = feedbackStats();
      const catLines = Object.entries(stats.byCategory)
        .map(([k, v]) => `  ${k}: ${v}`)
        .join('\n');
      const sentLines = Object.entries(stats.bySentiment)
        .map(([k, v]) => `  ${k}: ${v}`)
        .join('\n');
      let text = `**${stats.total} total feedback entries**\n\n**By category:**\n${catLines}\n\n**By sentiment:**\n${sentLines}`;
      if (stats.recent.length > 0) {
        const recentLines = stats.recent.map((e) => `- [${e.category}/${e.sentiment}] ${e.summary} — _${e.userName}_`);
        text += `\n\n**Most recent:**\n${recentLines.join('\n')}`;
      }
      return textResult(text);
    } catch (e) {
      return toolError('Failed to get stats', e);
    }
  },
);
