# Finding your way

All four apps share one layout.

## What do you want to do?

- [Start a first local project and run a plan](/docs/ticket-to-delivery#start-your-first-local-project)
- [Hand a job to Jarl from Claude Code or Codex](/docs/operator-guide#hand-work-to-jarl)
- [Find out why a task is waiting](/docs/operator-guide#find-your-next-action)
- [Check which commit and tests QA reviewed](/docs/operator-guide#check-what-qa-tested)
- [Find the verified commit and create a local branch](/docs/operator-guide#find-the-verified-commit-and-create-a-local-branch)
- [Get a factory service answering again](/docs/troubleshooting#the-factory-isnt-answering)

## Top bar: this project

The top bar holds the app switcher, the **project picker** and the tabs for the selected project. Every top-bar page shows only the selected project's data, or says **All projects** in its header when it shows everything. The app switcher keeps the selected project when you jump between Sindri, Mimir, Heimdall and Skidbladnir. On global pages the picker is disabled, because they cover every project.

| App         | Top bar                                                                                                                                                                     |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Sindri      | Overview; **Intake**: Inbox, Director; **Define**: Specs, Plans; **Execute**: Runs, Needs you; **Ship & learn**: Deliveries, Knowledge, Autonomy; the Project settings gear |
| Mimir       | Overview, Missions, Crews, Reviews, Activity                                                                                                                                |
| Heimdall    | **Watch**: Overview, Pipeline, Crews & agents, Execution graph, Activity; **Decide**: In progress, Quality & approvals, Autonomy, Jarl; the **New work** button             |
| Skidbladnir | Worker fleet, Launch, Event history                                                                                                                                         |

## Bottom bar: everything global

The fixed bar at the bottom holds what is not about one project, left to right:

1. **Connection status**: _Live_, _Reconnecting · data may be delayed_ or _Offline · showing the last snapshot_, with a **Reconnect** button when not live. See [Reconnecting](/docs/troubleshooting#reconnecting).
2. **Session state**: _Read-only_ or _Operator unlocked_. Click it to see what you may do and to unlock. In Sindri, unlocking means entering the approval pairing code; in Heimdall, the operator code (and pairing Sindri). Mimir always shows _Operator unlocked_, because its token allows every action. Skidbladnir has no session.
3. **Global pages**: Sindri: Projects, Harnesses, Autonomy (all), Settings. Mimir: Projects, Settings. Heimdall: Notifications, Documents, Projects, Connections, Fleet, Autonomy (all). Skidbladnir: Setup guide.
4. **App extras**: Mimir's **?** help button; Skidbladnir's simulation or cloud mode badge.
5. **Help**: Docs and Ask.
6. **Account**: the theme menu (light, dark, system; shared by the apps in this browser) and Sign out (not in Skidbladnir).

On a narrow screen the bar keeps the status, the session icon and Docs, and a **More** button opens a sheet with the global pages, Ask, Shortcuts, the theme and Sign out.

## Every screen

{{nav-map}}

## Docs

Opens these pages. It keeps the app around them, so you can read next to your work. Every page header has a small **?** that explains the page and links here. Every status pill has a tooltip with its meaning and raw value; the full list is in [Statuses](/docs/statuses).

## Ask

Open **Ask** for a local explanation and a link to the current screen’s guide. In Mimir and Skidbladnir, **Open the Guide in Sindri** opens help for the same screen. You can ask how to do a task from the bundled docs. To ask about a particular run or waiting decision, select its project in Sindri or Heimdall and open **Ask** there. The Guide can read a summary of that project and point you to the screen where you can act.

Good questions:

- "Why is this run waiting?"
- "What does the steward want me to decide?"
- "Why can't I export this delivery?"

## The factory window

Choose **Page Guide** in the Mac factory window’s toolbar to read about the current screen. Search for a job such as “first project,” “waiting for approval” or “QA commit,” then open the matching walkthrough.

On a Mac with the Viking Factory menu bar app, **Open Factory Window** (`⌘O`, or **Open Heimdall** in the companion) shows every page in one app window instead of browser tabs. Its toolbar has a tab each for Heimdall, Sindri, Mimir, Skidbladnir and Docs (`⌘1` … `⌘5`), **Back**, **Forward** and **Reload** (`⌘[`, `⌘]`, `⌘R`), and **Open in Browser** (`⇧⌘O`) for the current page. Each tab remembers its last page, and sign-ins persist across launches; signing in to a browser is separate. Downloads such as patches go to your Downloads folder. Links outside the factory open in your default browser. While the window is open the app sits in the Dock and in `⌘Tab`; the setup and update window is now called _Viking Factory Companion_.

## Keyboard shortcuts

Press `?` in Sindri, Mimir or Heimdall to see the shortcuts (on a narrow screen also under **More** → Shortcuts). Today:

| App      | Keys                    | Does                                                    |
| -------- | ----------------------- | ------------------------------------------------------- |
| Sindri   | `Alt+1` … `Alt+0`       | switch between the first ten tabs (outside text fields) |
| Mimir    | `g o`, `g m`, `g r`     | go to Overview, Missions, Reviews                       |
| Mimir    | `?`, `Esc`              | show help, close dialogs                                |
| Heimdall | `⌘K` / `Ctrl+K`         | jump to a page or record                                |
| Heimdall | `Alt` + arrows, `Enter` | move a node in the execution graph, open its details    |
