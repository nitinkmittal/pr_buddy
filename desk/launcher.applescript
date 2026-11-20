-- PR Buddy launcher (built by setup.sh): starts the server and desk bot without a terminal.
-- __REPO__ is replaced with the repository path when the app is built.
-- --keep-desk: opening it while PR Buddy runs just shows the dashboard, so running reviews aren't closed.
on run
	set repoPath to "__REPO__"
	set logPath to repoPath & "/tmp/launch.log"
	try
		do shell script "mkdir -p " & quoted form of (repoPath & "/tmp") & " && " & quoted form of (repoPath & "/start.sh") & " --keep-desk > " & quoted form of logPath & " 2>&1"
	on error
		-- start.sh prints a one-line, user-facing reason as its last line.
		set reason to do shell script "tail -n 1 " & quoted form of logPath & " || true"
		display dialog "PR Buddy couldn't start." & return & return & reason buttons {"Open log", "OK"} default button "OK" with icon caution with title "PR Buddy"
		if button returned of result is "Open log" then do shell script "open " & quoted form of logPath
	end try
end run
