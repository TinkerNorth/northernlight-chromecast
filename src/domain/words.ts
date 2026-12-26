/** What the TV says when it shows no picture, in one language. */
export interface ScreenWords {
    readonly lang: string;
    readonly lost: string;
    readonly starting: string;
    readonly unshown: string;
}

/**
 * Build the frozen words of one language.
 * @param lang - Language tag of the words.
 * @param starting - A stream is starting.
 * @param lost - The connection to the PC is lost.
 * @param unshown - The stream could not start or play.
 * @returns Frozen ScreenWords.
 */
function words(
    lang: string,
    starting: string,
    lost: string,
    unshown: string
): ScreenWords {
    return Object.freeze({ lang, lost, starting, unshown });
}

const ENGLISH = words(
    'en',
    'Starting…',
    'Connection lost',
    "Couldn't show the screen"
);

export const SCREEN_LANGUAGES: readonly ScreenWords[] = Object.freeze([
    ENGLISH,
    words('bs', 'Pokretanje…', 'Veza prekinuta', 'Nije moguće prikazati ekran'),
    words(
        'de',
        'Startet…',
        'Verbindung verloren',
        'Bildschirm konnte nicht angezeigt werden'
    ),
    words(
        'es',
        'Iniciando…',
        'Conexión perdida',
        'No se pudo mostrar la pantalla'
    ),
    words(
        'fr',
        'Démarrage…',
        'Connexion perdue',
        "Impossible d'afficher l'écran"
    ),
    words(
        'pt-BR',
        'Iniciando…',
        'Conexão perdida',
        'Não foi possível mostrar a tela'
    )
]);

/**
 * Read the language of a language tag, without its region or script.
 * @param tag - Language tag.
 * @returns Lower-case primary language.
 */
function primaryLanguage(tag: string): string {
    return tag.toLowerCase().replace(/-.*/u, '');
}

/**
 * Choose the words for the first of the browser's languages the receiver
 * speaks, whatever its region: any Portuguese gets the Brazilian words.
 * @param languages - The browser's language tags, most wanted first.
 * @returns The words of that language, or the English ones.
 */
export function chooseScreenWords(languages: readonly string[]): ScreenWords {
    for (const tag of languages) {
        const found = SCREEN_LANGUAGES.find(
            ({ lang }) => primaryLanguage(lang) === primaryLanguage(tag)
        );

        if (found !== undefined) {
            return found;
        }
    }

    return ENGLISH;
}
