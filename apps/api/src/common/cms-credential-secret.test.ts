import { chmod, mkdtemp, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import { CmsCredentialSecretError, readCmsCredentialSecret } from "./secret-store";

describe("CMS credential secret store", () => {
  it("resolves a strict local WordPress credential without returning its reference", async () => {
    const path = await registry({
      schemaVersion: 1,
      credentials: { sc_1234567890abcdef: { versions: { "1": wordpressMaterial() } } }
    });
    await expect(readCmsCredentialSecret(
      "secret://site-credentials/sc_1234567890abcdef/versions/1",
      { cmsFamily: "wordpress", authMethod: "application_password", version: 1 },
      { path }
    )).resolves.toEqual({
      kind: "wordpress_application_password",
      username: "publisher",
      applicationPassword: "abcdefghijkl"
    });
  });

  it.each([
    ["non-local provider", "vault://sites/example/wordpress", "cms_secret_ref_unsupported"],
    ["missing ref", "secret://site-credentials/sc_0000000000000000/versions/1", "cms_secret_not_found"]
  ])("rejects %s", async (_name, ref, code) => {
    const path = await registry({ schemaVersion: 1, credentials: {} });
    await expect(readCmsCredentialSecret(ref, { cmsFamily: "wordpress", authMethod: "application_password", version: 1 }, { path }))
      .rejects.toMatchObject({ code });
  });

  it("rejects ambiguous fields so a raw token cannot be silently ignored", async () => {
    const path = await registry({
      schemaVersion: 1,
      credentials: { sc_1234567890abcdef: { versions: { "1": {
        ...wordpressMaterial(),
        material: { username: "publisher", applicationPassword: "abcdefghijkl", token: "unexpected" }
      } } } }
    });
    await expect(readCmsCredentialSecret(
      "secret://site-credentials/sc_1234567890abcdef/versions/1",
      { cmsFamily: "wordpress", authMethod: "application_password", version: 1 },
      { path }
    )).rejects.toMatchObject({
      code: "cms_secret_shape_invalid"
    });
  });

  it("rejects symlinked registries", async () => {
    const directory = await mkdtemp(join(tmpdir(), "veriflow-cms-secret-link-"));
    const target = join(directory, "target.json");
    const link = join(directory, "site_credentials.json");
    await writeFile(target, "{}\n", { mode: 0o600 });
    await symlink(target, link);
    await expect(readCmsCredentialSecret(
      "secret://site-credentials/sc_1234567890abcdef/versions/1",
      { cmsFamily: "wordpress", authMethod: "application_password", version: 1 },
      { path: link }
    )).rejects.toBeInstanceOf(CmsCredentialSecretError);
  });
});

async function registry(value: Record<string, unknown>) {
  const directory = await mkdtemp(join(tmpdir(), "veriflow-cms-secret-"));
  const path = join(directory, "site_credentials.json");
  await writeFile(path, `${JSON.stringify(value)}\n`, { mode: 0o600 });
  await chmod(path, 0o600);
  return path;
}

function wordpressMaterial() {
  return {
    cmsFamily: "wordpress",
    authMethod: "application_password",
    material: { username: "publisher", applicationPassword: "abcd efgh ijkl" }
  };
}
