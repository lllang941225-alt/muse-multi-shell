import sys, json, urllib.request, urllib.error, os, shutil, subprocess, tempfile

version = sys.argv[1]  # e.g. 1.3.2
token = sys.stdin.read().strip()
repo = "lllang941225-alt/muse-multi-shell"
base = os.path.expanduser("~/workspace/your_files/muse-multi-shell")

def api(method, url, data=None, ctype="application/json"):
    req = urllib.request.Request(url, method=method, data=data,
        headers={"Authorization": f"Bearer {token}", "Accept": "application/vnd.github+json",
                 "Content-Type": ctype, "User-Agent": "muse-shell-publish"})
    with urllib.request.urlopen(req) as r:
        body = r.read()
        return r.status, json.loads(body) if body else {}

tmp = tempfile.mkdtemp()
clone_url = f"https://x-access-token:{token}@github.com/{repo}.git"
subprocess.run(["git", "clone", "--depth", "1", clone_url, tmp + "/r"],
               check=True, capture_output=True)
r = tmp + "/r"
for name in os.listdir(r):
    if name == ".git":
        continue
    p = os.path.join(r, name)
    shutil.rmtree(p) if os.path.isdir(p) else os.remove(p)
for item in ["src", "publish", "build-v3.bat", "README-使用说明.md"]:
    s = os.path.join(base, item)
    d = os.path.join(r, item)
    if os.path.isdir(s):
        shutil.copytree(s, d, ignore=shutil.ignore_patterns("dist", "__pycache__"))
    else:
        shutil.copy2(s, d)
subprocess.run(["git", "-C", r, "add", "-A"], check=True)
subprocess.run(["git", "-C", r, "-c", "user.name=lllang941225-alt",
                "-c", "user.email=lllang941225-alt@users.noreply.github.com",
                "commit", "-m", f"v{version}"], check=True, capture_output=True)
subprocess.run(["git", "-C", r, "push", "origin", "main"], check=True, capture_output=True)
print("code pushed")

try:
    _, rel = api("GET", f"https://api.github.com/repos/{repo}/releases/tags/v{version}")
    print("release exists", rel["id"])
except urllib.error.HTTPError as e:
    if e.code != 404:
        raise
    notes = (f"v{version}\n\nExisting users: check for updates in the shell. "
             "New users: download the source zip, extract, double-click build-v3.bat.")
    _, rel = api("POST", f"https://api.github.com/repos/{repo}/releases",
                 json.dumps({"tag_name": f"v{version}", "name": f"v{version}", "body": notes}).encode())
    print("release created", rel["id"])

existing = {a["name"] for a in rel.get("assets", [])}
assets = [
    os.path.join(base, f"muse-multi-shell-source-v{version}.zip"),
    os.path.join(base, "publish/dist/app-update.zip"),
    os.path.join(base, "publish/dist/app-update.zip.sha256"),
]
for path in assets:
    name = os.path.basename(path)
    if name in existing:
        print("skip existing", name)
        continue
    with open(path, "rb") as f:
        data = f.read()
    url = f"https://uploads.github.com/repos/{repo}/releases/{rel['id']}/assets?name={name}"
    _, a = api("POST", url, data, "application/octet-stream")
    print("uploaded", name, a["size"])

_, latest = api("GET", f"https://api.github.com/repos/{repo}/releases/latest")
print("latest:", latest["tag_name"], [a["name"] for a in latest["assets"]])
shutil.rmtree(tmp, ignore_errors=True)
