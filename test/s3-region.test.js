import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { S3Client, CreateBucketCommand, PutObjectCommand, GetObjectCommand } from '@aws-sdk/client-s3';
import { startServer, TEST_CREDS } from './support/harness.js';

const srv = await startServer();
after(() => srv.close());

test('clients configured with any region name can sign in and store files', async () => {
  for (const region of ['us-east-1', 'eu-west-1', 'ap-southeast-1', 'home']) {
    const s3 = new S3Client({ endpoint: srv.url, region, forcePathStyle: true, credentials: TEST_CREDS });
    const Bucket = `region-${region}`;
    await s3.send(new CreateBucketCommand({ Bucket }));
    await s3.send(new PutObjectCommand({ Bucket, Key: 'a.txt', Body: region }));
    const got = await s3.send(new GetObjectCommand({ Bucket, Key: 'a.txt' }));
    assert.equal(await got.Body.transformToString(), region);
  }
});
