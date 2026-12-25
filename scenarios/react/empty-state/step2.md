Edit `src/App.jsx` so that an empty task list shows exactly:

```text
No tasks yet. Add your first task to get started.
```

Keep the list rendering for when there are tasks: the message should replace
the list, not sit beside it. The checks only confirm the empty-state message
is shown for the empty list; the `tasks` array stays empty in this scenario.
Save, check the **Preview**, then click **NEXT** to run the checks.

<details>
<summary>Hint</summary>

To show one thing *instead of* another, use a conditional expression:

```jsx
{tasks.length === 0 ? <p>…</p> : <ul>…</ul>}
```

(`condition && <p>…</p>` adds the message but leaves the empty list beside it.)

</details>
