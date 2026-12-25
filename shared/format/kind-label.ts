// why(invariant): kinds of work are typed by admins in any capitals; every list shows one with a capital first letter, and the stored text is what is sent back.
export const kindLabel = (label: string): string => label.charAt(0).toUpperCase() + label.slice(1)
