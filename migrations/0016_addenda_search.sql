CREATE VIRTUAL TABLE addenda_fts USING fts5(text, content='item_addenda', content_rowid='rowid', tokenize='trigram');
CREATE TRIGGER addenda_fts_insert AFTER INSERT ON item_addenda BEGIN
  INSERT INTO addenda_fts(rowid,text) VALUES(new.rowid,new.text);
END;
CREATE TRIGGER addenda_fts_delete AFTER DELETE ON item_addenda BEGIN
  INSERT INTO addenda_fts(addenda_fts,rowid,text) VALUES('delete',old.rowid,old.text);
END;
CREATE TRIGGER addenda_fts_update AFTER UPDATE OF text ON item_addenda BEGIN
  INSERT INTO addenda_fts(addenda_fts,rowid,text) VALUES('delete',old.rowid,old.text);
  INSERT INTO addenda_fts(rowid,text) VALUES(new.rowid,new.text);
END;
INSERT INTO addenda_fts(addenda_fts) VALUES('rebuild');
