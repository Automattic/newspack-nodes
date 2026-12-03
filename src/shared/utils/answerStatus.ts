/**
 * answerStatus — an answer, as the line a row or form shows for it.
 *
 * Every admin surface says the same three things about a command it sent: it is
 * working, it failed with this text, or it succeeded. Only the words differ,
 * so the words are the argument.
 */

/**
 * Render one subject's answer as the line and the tone its status shows.
 *
 * Outstanding beats answered: a row asked about again shows the work, not the
 * last result. The caller reads `busy` from the hook that owns the outbox
 * rather than keeping a flag of its own.
 *
 * The tone is the modifier class that goes on the caller's
 * `.newspack-nodes-status` element — `is-error`, `is-success`, or empty for a
 * line with nothing to colour.
 *
 * @param answer       The reply about this subject, if any.
 * @param texts        The words this surface uses.
 * @param texts.busy   Shown while the command is outstanding.
 * @param texts.failed Renders a refusal; the raw error stands when it is omitted.
 * @param texts.ok     Shown on success; omit to say nothing.
 * @param busy         Whether a command about this subject is outstanding.
 * @return The status line and its tone class.
 */
export function answerStatus(
	answer: { error?: string | null } | null,
	texts: {
		busy?: string;
		failed?: ( error: string ) => string;
		ok?: string;
	},
	busy = false
): { text: string; tone: string } {
	if ( busy ) {
		return { text: texts.busy ?? '', tone: '' };
	}
	if ( answer?.error ) {
		return {
			text: texts.failed ? texts.failed( answer.error ) : answer.error,
			tone: 'is-error',
		};
	}
	if ( answer && texts.ok ) {
		return { text: texts.ok, tone: 'is-success' };
	}
	return { text: '', tone: '' };
}
