const SENTENCES = {
  'not-here': 'This is a demo or a sandbox. It never sends feedback to GitHub.',
  'no-repository': 'Set the GitHub repository first.',
  'other-host': 'The repository must be on github.com.',
  'no-app': 'Set the id of the GitHub App.',
  'no-key': "The App's private key is missing. Set the deployment secret NUXT_GITHUB_APP_KEY_FEEDBACK and deploy again.",
  'bad-key': "The App's private key can't be read. Make a new one in GitHub and save it as the deployment secret NUXT_GITHUB_APP_KEY_FEEDBACK.",
  'key-refused': 'GitHub does not accept this key for this App id. Check that both belong to the same App.',
  'not-installed': 'The GitHub App is not installed on this repository. Install it there, or check the address.',
  suspended: 'The GitHub App is suspended on this repository. An owner of the repository can turn it on again in GitHub.',
  'no-permission': 'The GitHub App may not write issues in this repository. Give it "Issues: Read and write", then accept the change where the App is installed.',
  public: 'This repository is public. What people write goes there, so use a private or internal repository.',
  'no-issues': 'This repository takes no issues: they are turned off, or it is archived. Turn issues on in its settings in GitHub.',
  'repository-moved': 'This repository was moved or renamed. Set its new address.',
  'rate-limited': 'GitHub asked TokenScope to wait. It goes on by itself.',
  unreachable: 'GitHub does not answer. Try again later.',
  'item-refused': 'GitHub refused the text of an issue or a comment.',
} as const

export type GithubProblemCode = keyof typeof SENTENCES

export const problemSentence = (code: string): string => (code in SENTENCES ? SENTENCES[code as GithubProblemCode] : SENTENCES.unreachable)

// why(security): the code and nothing else, so no key, token or feedback text can ride an error into a log.
export class GithubProblem extends Error {
  constructor(
    readonly code: GithubProblemCode,
    readonly waitUntil: Date | null = null,
  ) {
    super(code)
    this.name = 'GithubProblem'
  }
}

export class IssueLost extends Error {
  constructor(readonly how: 'gone' | 'moved') {
    super(how)
    this.name = 'IssueLost'
  }
}

export class OutOfTime extends Error {
  constructor() {
    super('out of time')
    this.name = 'OutOfTime'
  }
}
