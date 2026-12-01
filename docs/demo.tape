# Records docs/demo.gif — the README demo.
# Regenerate from the repo root with:  vhs docs/demo.tape
# Output is real querydig output on examples/sample-app; it is only printed
# line by line (see the npx wrapper below) so viewers can follow along.
Output docs/demo.gif

Set Shell "bash"
Set Theme "Snazzy"
Set FontFamily "MesloLGLDZ Nerd Font Mono"
Set FontSize 18
Set LineHeight 1.2
Set Width 1400
Set Height 1000
Set Padding 32
Set Margin 24
Set MarginFill "#1e1f29"
Set BorderRadius 12
Set WindowBar Colorful
Set Framerate 24
Set TypingSpeed 85ms
Set CursorBlink false

Hide
Type `cd examples/sample-app && export PS1='\[\e[1;35m\]~/my-app\[\e[0m\] \[\e[1;36m\]❯\[\e[0m\] '`
Enter
Type `npx() { FORCE_COLOR=1 command npx -y "$@" 2>&1 | while IFS= read -r l; do printf '%s\n' "$l"; sleep 0.07; done; }`
Enter
Type "command npx -y querydig --version >/dev/null && clear"
Enter
Sleep 5s
Show

# Step 1: scan
Sleep 600ms
Type "# 1. Scan your project. No install, no config."
Sleep 900ms
Enter
Sleep 300ms
Type "npx querydig --limit 4"
Sleep 600ms
Enter
Sleep 5s

# Step 2: understand a finding
Hide
Type "clear"
Enter
Show
Sleep 500ms
Type "# 2. Learn why a rule matters, with a before/after fix."
Sleep 900ms
Enter
Sleep 300ms
Type "npx querydig explain QD002"
Sleep 600ms
Enter
Sleep 5s

# Step 3: badge
Hide
Type "clear"
Enter
Show
Sleep 500ms
Type "# 3. Put your query health grade in the README."
Sleep 900ms
Enter
Sleep 300ms
Type "npx querydig badge"
Sleep 600ms
Enter
Sleep 6s
