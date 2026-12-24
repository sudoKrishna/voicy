// Probe only the origin with HEAD. No API keys, prompts or generated audio.
for (const host of ["api.deepseek.com", "tts.us.assemblyai.com"]) {
  const origin = "https://" + host + "/";
  const probe = ["--head", "--output", "/dev/null", "--write-out",
    "%{num_connects} %{time_namelookup} %{time_connect} %{time_appconnect} %{time_starttransfer} %{http_code}\\n", origin];
  const result = Bun.spawnSync(["curl", "-q", "--http1.1", "--silent", "--show-error", "--max-time", "12", ...probe, ...probe]);
  if (result.exitCode) {
    console.error(result.stderr.toString());
    process.exitCode = 1;
    continue;
  }
  console.log(host, "HEAD timing (ms)");
  const ms = (seconds: number) => Math.round(seconds * 1000);
  for (const line of result.stdout.toString().trim().split("\n")) {
    const [connections, dns, tcp, tls, firstByte, status] = line.split(" ").map(Number);
    console.log({reused: connections === 0, dns: ms(dns!), tcp: ms(tcp! - dns!),
      tls: ms(tls! - tcp!), firstByte: ms(firstByte!), status});
  }
}
