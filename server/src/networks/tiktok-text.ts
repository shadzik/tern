/** What Tern writes down about posts on TikTok. The website recognizes these sentences and has its own in each language. */

/** Why TikTok gave up on a post, by the code it gives. */
export const TIKTOK_REASONS = {
  duration_check_failed: 'the length of the video is not allowed',
  file_format_check_failed: 'the format of the file is not supported',
  frame_rate_check_failed: 'the frame rate of the video is not supported',
  picture_size_check_failed: 'the size of a picture is not supported',
  video_pull_failed: 'it could not download the video from this server',
  photo_pull_failed: 'it could not download the photos from this server',
  spam_risk: 'it considers the post risky or spam',
  spam_risk_text: 'it considers the text risky or spam',
  spam_risk_too_many_posts: 'apps have posted too much for this account in the last 24 hours',
  spam_risk_user_banned_from_posting: 'this account may not post at the moment',
  auth_removed: 'the account has taken away the access',
  publish_cancelled: 'it was canceled',
  internal: 'it had a problem of its own',
} as const;
export type TikTokReason = keyof typeof TIKTOK_REASONS;

export const tiktokRefusal = (code: string | null): string =>
  `TikTok did not take the post: ${TIKTOK_REASONS[code as TikTokReason] ?? code ?? 'it gave no reason'}. Nothing was published.`;

export const TIKTOK_BUSY = 'TikTok has the post and is still processing it. It appears on the profile within a few minutes.';
export const DRAFT_BUSY = 'TikTok has the draft and is still processing it. It appears in the inbox of the TikTok app within a few minutes.';
export const DRAFT_READY = 'The draft is in the inbox of the TikTok app. Open the message there to finish and post it.';
export const CHOICE_GONE = 'This TikTok account can no longer post for the people who were chosen. Nothing was published.';
export const tooLongText = (seconds: number, max: number): string => `The video is ${seconds} s long; TikTok lets this account post up to ${max} s. Nothing was published.`;
