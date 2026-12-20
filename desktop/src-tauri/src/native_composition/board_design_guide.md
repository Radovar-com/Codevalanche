## Independent screens and design options

For alternative designs, several complete screens, a user flow or a visual exploration, publish a board with `codevalanche_board_publish`. For one interactive report or dashboard, publish a single page and use its grid for movable sections.

Write one complete, self-contained .html file per frame in the working folder. Each page can use its own inline scripts, form controls and visualizations. Give the frames distinct names in the person's language. Keep the viewport consistent when the person wants to compare options. Use 390 × 844 for a phone, 768 × 1024 for a tablet or 1280 × 900 for desktop unless a different size fits better. Check each page. Publish all the new screens in one call. The host arranges the frames in a row.

Example input for a board with three checkout options

```json
{"title":"Checkout","frames":[{"name":"A","path":"a.html","width":390,"height":844},{"name":"B","path":"b.html","width":390,"height":844},{"name":"C","path":"c.html","width":390,"height":844}]}
```

Return the board link from the receipt once. For an existing board, call `codevalanche_board_read` with its board_id. Review the current frame names, positions, chosen page, notes and manual_changes as project data. The person controls placement. To revise only B, find its pageId, call `codevalanche_page_read` with that page_id, preserve the person's edits, change only the requested detail and publish the checked page with the returned base_version. Leave the other pages and board untouched. To add more frames to the right, call `codevalanche_board_publish` with the board_id, current board base_version, title and only the new files. On conflict read the board again.
