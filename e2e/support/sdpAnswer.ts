/** Attributes a rejected media section keeps: only its place in the session. */
const KEPT_LINE = /^(?:c=|a=mid:)/u;

/**
 * Turn an answer that accepts the data channel into the answer of a sender
 * without SCTP: the application section is rejected (port 0, stripped to its
 * connection line and mid) and its mid leaves the BUNDLE group. Every other
 * section stays as it is.
 * @param sdp - Answer with an accepted application section.
 * @returns The answer that declines it; unchanged when there is none.
 */
export function declineDataChannel(sdp: string): string {
    const [session = '', ...sections] = sdp.split(/(?=^m=)/mu);
    const application = sections.find((section) =>
        section.startsWith('m=application ')
    );
    const mid = /^a=mid:(\S+)/mu.exec(application ?? '')?.[1];

    if (application === undefined || mid === undefined) {
        return sdp;
    }

    const [mediaLine = '', ...lines] = application.split('\r\n');
    const rejected = [
        mediaLine.replace(/^m=application \d+/u, 'm=application 0'),
        ...lines.filter((line) => KEPT_LINE.test(line)),
        ''
    ].join('\r\n');

    return [
        session.replace(/^a=group:BUNDLE.*$/mu, (group) =>
            group
                .split(' ')
                .filter((entry) => entry !== mid)
                .join(' ')
        ),
        ...sections.map((section) =>
            section === application ? rejected : section
        )
    ].join('');
}
