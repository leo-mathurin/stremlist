import {
  DeleteObjectsCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
} from "@aws-sdk/client-s3";
import type { ProviderId } from "@stremlist/shared/providers";
import type { z } from "zod";
import { getR2Bucket, getR2Client } from "./r2";

function isR2Error(error: unknown, name: string, status: number) {
  if (!error || typeof error !== "object") return false;
  const candidate = error as {
    name?: string;
    $metadata?: { httpStatusCode?: number };
  };
  return (
    candidate.name === name || candidate.$metadata?.httpStatusCode === status
  );
}

/** Whether an R2 error means that the object does not exist. */
export function isNotFound(error: unknown) {
  return isR2Error(error, "NoSuchKey", 404);
}

/** Whether an R2 error means that a conditional write lost a race. */
export function isPreconditionFailed(error: unknown) {
  return isR2Error(error, "PreconditionFailed", 412);
}

/**
 * Where a Connection keeps its objects (Action membership, Provider sync
 * state). A disconnect deletes everything under it.
 */
export function connectionPrefix(accountId: string, provider: ProviderId) {
  return `connections/${accountId}/${provider}/`;
}

/**
 * A JSON object with its ETag, for a conditional write later (see
 * `writeJson`). Null when it does not exist. Other errors throw.
 */
export async function readJsonVersion(key: string, signal?: AbortSignal) {
  try {
    const response = await getR2Client().send(
      new GetObjectCommand({ Bucket: getR2Bucket(), Key: key }),
      { abortSignal: signal },
    );
    if (!response.Body) return null;
    return {
      value: JSON.parse(await response.Body.transformToString()) as unknown,
      etag: response.ETag,
    };
  } catch (error) {
    if (isNotFound(error)) return null;
    throw error;
  }
}

/**
 * A JSON object parsed with `schema`, or null when it does not exist. Other
 * errors throw.
 */
export async function readJson<T>(
  key: string,
  schema: z.ZodType<T>,
  signal?: AbortSignal,
) {
  const value = (await readJsonVersion(key, signal))?.value;
  return value == null ? null : schema.parse(value);
}

/**
 * Store a private JSON object that is never cached on the way. With
 * `expected`, the write happens only while the object is still that version
 * (its ETag), or still missing (null); otherwise it throws an error that
 * `isPreconditionFailed` recognizes. Returns the new ETag.
 */
export async function writeJson(
  key: string,
  value: unknown,
  expected?: { etag: string | null },
) {
  const { ETag } = await getR2Client().send(
    new PutObjectCommand({
      Bucket: getR2Bucket(),
      Key: key,
      Body: Buffer.from(JSON.stringify(value)),
      ContentType: "application/json",
      CacheControl: "private, max-age=0, must-revalidate",
      ...(expected
        ? expected.etag === null
          ? { IfNoneMatch: "*" }
          : { IfMatch: expected.etag }
        : {}),
    }),
  );
  return ETag;
}

/** Delete a prefix page by page, optionally retaining a nested prefix. */
export async function deletePrefix(prefix: string, retainedPrefix?: string) {
  const client = getR2Client();
  const bucket = getR2Bucket();
  let continuationToken: string | undefined;
  do {
    const page = await client.send(
      new ListObjectsV2Command({
        Bucket: bucket,
        Prefix: prefix,
        ContinuationToken: continuationToken,
      }),
    );
    const keys = (page.Contents ?? []).flatMap((object) =>
      object.Key && (!retainedPrefix || !object.Key.startsWith(retainedPrefix))
        ? [{ Key: object.Key }]
        : [],
    );
    if (keys.length > 0) {
      const result = await client.send(
        new DeleteObjectsCommand({
          Bucket: bucket,
          Delete: { Objects: keys, Quiet: true },
        }),
      );
      if (result.Errors?.length) {
        throw new Error(
          `Could not delete ${result.Errors.length} objects under ${prefix}`,
        );
      }
    }
    continuationToken = page.IsTruncated
      ? page.NextContinuationToken
      : undefined;
  } while (continuationToken);
}
