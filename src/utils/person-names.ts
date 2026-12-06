// A Latin letter followed by the accents NFD split off it.
const LATIN_ACCENTS = /(\p{Script=Latin})[\u0300-\u036f]+/gu

/**
 * A person's name in the form names are compared in: case and Latin accents
 * ignored, so "Zoë" and "zoe" are the same name.
 *
 * Unlike a label name, which drops every mark the way Todoist's filter query
 * does, only an accent (U+0300 to U+036F) on a Latin letter is dropped. In
 * other scripts a mark is part of the letter, and dropping it would make
 * "майя" and "маия", "राम" and "रमा", or "が" and "か", one name that could
 * resolve to the wrong person.
 */
export function toComparablePersonName(name: string): string {
    return name.normalize('NFD').replace(LATIN_ACCENTS, '$1').normalize('NFC').toLowerCase()
}
