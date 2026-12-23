// why(invariant): how an amount with no price for part of it can be wrong. true: it can only rise, so "at least". 'may-fall': it is what is left of a total after people whose own part is not known, so it can also fall.
export type ChargeGap = true | 'may-fall'
