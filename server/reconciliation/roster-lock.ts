// why(invariant): the roster read and the personal-field removal serialise on this one advisory lock, so they must name it from one place
export const ROSTER_LOCK = 'directory-roster'
