-- Bring an already-open PR Buddy dashboard tab in Chrome to the front; open a new one only if none exists.
-- Usage: osascript open-dashboard.applescript <url to open> <dashboard base url>
on run argv
	set targetURL to item 1 of argv
	set baseURL to item 2 of argv
	try
		if application "Google Chrome" is running then
			tell application "Google Chrome"
				repeat with w in windows
					set tabIndex to 0
					repeat with t in tabs of w
						set tabIndex to tabIndex + 1
						set tabURL to URL of t
						-- Skip the compact floating views; only reuse a real dashboard tab.
						if tabURL starts with baseURL and tabURL does not contain "mini" and tabURL does not contain "desk" then
							set active tab index of w to tabIndex
							set index of w to 1
							activate
							return "focused"
						end if
					end repeat
				end repeat
			end tell
		end if
	end try
	do shell script "open -a 'Google Chrome' " & quoted form of targetURL & " || open " & quoted form of targetURL
	return "opened"
end run
