import { connect, type FeedbackTarget } from './connection'
import { GithubProblem, problemSentence } from './problem'

const CHECK_MS = 30_000

export async function connectionProblem(target: FeedbackTarget): Promise<string | null> {
  try {
    await connect(target, Date.now() + CHECK_MS, { fresh: true })
    return null
  } catch (e) {
    if (e instanceof GithubProblem) return e.code === 'rate-limited' ? 'GitHub asked TokenScope to wait. Try again in an hour.' : problemSentence(e.code)
    throw e
  }
}
