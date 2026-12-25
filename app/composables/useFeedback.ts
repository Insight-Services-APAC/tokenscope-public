import { computed, watch } from 'vue'
import { useAlertCounts } from './useAlertCounts'
import type { FeedbackButton, FeedbackKind, FEEDBACK_PICTURE_TYPES } from '#shared/schemas/feedback'

export interface FeedbackDrawerState {
  tab: 'send' | 'mine'
  focus: string | null
}

export function useFeedbackDrawer() {
  const state = useState<FeedbackDrawerState | null>('ts:feedback-drawer', () => null)
  return {
    state,
    open: (at: Partial<FeedbackDrawerState> = {}) => {
      state.value = { tab: 'send', focus: null, ...at }
    },
    close: () => {
      state.value = null
    },
  }
}

export interface FeedbackDraft {
  kind: FeedbackKind
  text: string
  picture: { type: (typeof FEEDBACK_PICTURE_TYPES)[number]; base64: string } | null
}

export const emptyDraft = (): FeedbackDraft => ({ kind: 'wrong', text: '', picture: null })

// why(invariant): held outside the drawer, so closing it by accident keeps what was typed.
export const useFeedbackDraft = () => useState<FeedbackDraft>('ts:feedback-draft', emptyDraft)

export function useFeedbackButton() {
  const { feedbackRead } = useAlertCounts()
  // why(invariant): the last answer is kept across layouts and failed reads, so the button does not flicker.
  const held = useState<FeedbackButton>('ts:feedback-button', () => 'none')
  watch(
    () => feedbackRead?.value,
    (now) => {
      if (now !== undefined) held.value = now
    },
    { immediate: true },
  )
  return computed(() => held.value)
}
