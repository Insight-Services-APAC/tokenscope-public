import { defineEventHandler, sendRedirect, setResponseHeaders } from 'h3'
import { recordAuditEvent } from '../../../../db/audit'
import { withRequestRls } from '../../../../db/request-rls'
import { tryAuth } from '../../../../utils/auth'
import { requireUuidParam } from '../../../../utils/require-uuid-param'
import { askedFrom, refusal } from '../../../../feedback/guard'
import { pictureOf, pictureSharedByLink } from '../../../../feedback/store'
import { isPlatformAdmin } from '../../../../../shared/auth/roles'
import { feedbackPictureHref } from '../../../../../shared/schemas/feedback'

export default defineEventHandler(async (event) => {
  const id = requireUuidParam(event, 'id', 'feedback id')
  const session = await tryAuth(event)
  // why(security): the link is pressed in GitHub, so who is signed out goes to sign in and comes back; nothing is read before that.
  if (!session) return sendRedirect(event, `/login?next=${encodeURIComponent(feedbackPictureHref(id))}`)

  const picture = await withRequestRls(event, async (tx) => {
    // why(security): one answer for "none", "gone" and "not for you", so an id tells nothing; without its issue a picture is for admins only, as its sender was told.
    const found = isPlatformAdmin(session.role) || (await pictureSharedByLink(tx, id)) ? await pictureOf(tx, id) : null
    if (!found) throw refusal(404, 'Not Found', 'There is no picture here for you. It may have been deleted: pictures go after 90 days.')
    await recordAuditEvent(tx, {
      eventType: 'feedback-picture-shown',
      actorTeammateId: session.teammateId,
      subjectKind: 'feedback',
      subjectId: id,
      payload: { from: 'link' },
      ...askedFrom(event),
    })
    return found
  })
  setResponseHeaders(event, {
    'content-type': picture.type,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  return picture.bytes
})
